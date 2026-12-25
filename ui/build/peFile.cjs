// Minimal PE reader for the packaging guard: which DLLs (and symbols) a binary
// imports, which symbols it exports, and whether it is 32- or 64-bit. Pure
// Node, so the guard runs wherever the build does without dumpbin or objdump.
const fs = require('fs')

const IMPORT_DIRECTORY = 1
const EXPORT_DIRECTORY = 0
const RESOURCE_DIRECTORY = 2
const RT_VERSION = 16
const FIXED_INFO = Buffer.from([0xbd, 0x04, 0xef, 0xfe])
const DELAY_IMPORT_DIRECTORY = 13

function readCString(buffer, offset) {
  if (offset < 0 || offset >= buffer.length) throw new Error('string offset outside file')
  let end = offset
  while (end < buffer.length && buffer[end] !== 0) end += 1
  return buffer.toString('latin1', offset, end)
}

// Resource directory links are relative to the directory root, whereas the
// final data entry contains an RVA. Follow just type -> name -> language.
// Unusual layouts fall back to the original scan instead of rejecting the PE.
function versionResource(buffer, sections, { rva, size }) {
  if (!rva || size < 16) return null
  const section = sections.find(
    s => rva >= s.virtualAddress && rva + size <= s.virtualAddress + s.rawSize
  )
  if (!section) return null
  const start = section.rawOffset + rva - section.virtualAddress
  if (start + size > buffer.length) return null
  const resources = buffer.subarray(start, start + size)

  // The high bit marks a subdirectory. Name and language entries are
  // normally unique, so take the first one as the old scan did.
  function child(at, directory, id) {
    if (at + 16 > size) return null
    const count = resources.readUInt16LE(at + 12) + resources.readUInt16LE(at + 14)
    const end = at + 16 + count * 8
    if (end > size) return null
    for (let entry = at + 16; entry < end; entry += 8) {
      if (id !== undefined && resources.readUInt32LE(entry) !== id) continue
      const link = resources.readUInt32LE(entry + 4)
      if (Boolean(link & 0x80000000) !== directory) return null
      return link & 0x7fffffff
    }
    return null
  }

  const type = child(0, true, RT_VERSION)
  if (type === null) return null
  const name = child(type, true)
  if (name === null) return null
  const data = child(name, false)
  if (data === null || data + 16 > size) return null
  const offset = resources.readUInt32LE(data) - rva
  const length = resources.readUInt32LE(data + 4)
  if (offset < 0 || offset + length > size) return null
  return resources.subarray(offset, offset + length)
}

function parsePe(buffer) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) throw new Error('not a PE file')
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x4550) {
    throw new Error('missing PE signature')
  }
  const coff = peOffset + 4
  const machine = buffer.readUInt16LE(coff)
  const sectionCount = buffer.readUInt16LE(coff + 2)
  const optionalSize = buffer.readUInt16LE(coff + 16)
  const optional = coff + 20
  const magic = buffer.readUInt16LE(optional)
  if (magic !== 0x10b && magic !== 0x20b) throw new Error('unknown optional header')
  const is64 = magic === 0x20b
  const imageBase = is64
    ? Number(buffer.readBigUInt64LE(optional + 24))
    : buffer.readUInt32LE(optional + 28)
  const directoryCount = buffer.readUInt32LE(optional + (is64 ? 108 : 92))
  const directories = optional + (is64 ? 112 : 96)
  const directory = index =>
    index < directoryCount
      ? {
          rva: buffer.readUInt32LE(directories + index * 8),
          size: buffer.readUInt32LE(directories + index * 8 + 4),
        }
      : { rva: 0, size: 0 }

  const sections = []
  const sectionTable = optional + optionalSize
  for (let i = 0; i < sectionCount; i += 1) {
    const at = sectionTable + i * 40
    sections.push({
      virtualSize: buffer.readUInt32LE(at + 8),
      virtualAddress: buffer.readUInt32LE(at + 12),
      rawSize: buffer.readUInt32LE(at + 16),
      rawOffset: buffer.readUInt32LE(at + 20),
    })
  }
  const toOffset = rva => {
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.rawSize)
      if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
        return rva - section.virtualAddress + section.rawOffset
      }
    }
    throw new Error(`RVA 0x${rva.toString(16)} is outside every section`)
  }

  const thunkSize = is64 ? 8 : 4
  const readThunks = tableRva => {
    const symbols = []
    if (!tableRva) return symbols
    for (let at = toOffset(tableRva); at + thunkSize <= buffer.length; at += thunkSize) {
      const value = is64 ? buffer.readBigUInt64LE(at) : BigInt(buffer.readUInt32LE(at))
      if (value === 0n) break
      const byOrdinal = value >> BigInt(thunkSize * 8 - 1) === 1n
      symbols.push(
        byOrdinal
          ? `#${Number(value & 0xffffn)}`
          : readCString(buffer, toOffset(Number(value & 0x7fffffffn)) + 2)
      )
    }
    return symbols
  }

  const imports = []
  const importDirectory = directory(IMPORT_DIRECTORY)
  if (importDirectory.rva) {
    for (let at = toOffset(importDirectory.rva); at + 20 <= buffer.length; at += 20) {
      const lookupRva = buffer.readUInt32LE(at)
      const nameRva = buffer.readUInt32LE(at + 12)
      const addressRva = buffer.readUInt32LE(at + 16)
      if (!lookupRva && !nameRva && !addressRva) break
      imports.push({
        dll: readCString(buffer, toOffset(nameRva)),
        delayed: false,
        symbols: readThunks(lookupRva || addressRva),
      })
    }
  }

  const delayDirectory = directory(DELAY_IMPORT_DIRECTORY)
  if (delayDirectory.rva) {
    for (let at = toOffset(delayDirectory.rva); at + 32 <= buffer.length; at += 32) {
      const attributes = buffer.readUInt32LE(at)
      const rawName = buffer.readUInt32LE(at + 4)
      const rawNames = buffer.readUInt32LE(at + 16)
      if (!rawName) break
      // Attribute bit 0 marks RVAs; images from before VC7 stored full addresses.
      const rva = value => (attributes & 1 || !value ? value : value - imageBase)
      imports.push({
        dll: readCString(buffer, toOffset(rva(rawName))),
        delayed: true,
        symbols: readThunks(rva(rawNames)),
      })
    }
  }

  const exports = []
  const exportDirectory = directory(EXPORT_DIRECTORY)
  if (exportDirectory.rva) {
    const at = toOffset(exportDirectory.rva)
    const nameCount = buffer.readUInt32LE(at + 24)
    const names = toOffset(buffer.readUInt32LE(at + 32))
    for (let i = 0; i < nameCount; i += 1) {
      exports.push(readCString(buffer, toOffset(buffer.readUInt32LE(names + i * 4))))
    }
  }

  // The compiler toolset that linked the image, e.g. [14, 42] for MSVC 14.42.
  const linkerVersion = [buffer[optional + 2], buffer[optional + 3]]

  // File version from the version resource (VS_FIXEDFILEINFO), if present.
  let fileVersion = null
  let source = versionResource(buffer, sections, directory(RESOURCE_DIRECTORY))
  let fixedInfo = source?.indexOf(FIXED_INFO) ?? -1
  if (fixedInfo < 0 || fixedInfo + 16 > source.length) {
    source = buffer
    fixedInfo = buffer.indexOf(FIXED_INFO)
  }
  if (fixedInfo >= 0 && fixedInfo + 16 <= source.length) {
    const high = source.readUInt32LE(fixedInfo + 8)
    const low = source.readUInt32LE(fixedInfo + 12)
    fileVersion = [high >>> 16, high & 0xffff, low >>> 16, low & 0xffff]
  }

  return { machine, is64, imports, exports, linkerVersion, fileVersion }
}

function readPe(file) {
  return parsePe(fs.readFileSync(file))
}

module.exports = { parsePe, readPe }
