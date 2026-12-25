/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

// Keep the preview script-free and expose no bridge to page content.
window.addEventListener('DOMContentLoaded', () => {
  const invoke = (id: string) => ipcRenderer.invoke('export:' + id).catch(() => false)
  const action = (id: string, feedback: string) => {
    const button = document.getElementById(id) as HTMLButtonElement
    const label = button.textContent
    button.addEventListener('click', async () => {
      button.disabled = true
      button.textContent = (await invoke(id)) ? feedback : 'Failed'
      setTimeout(() => {
        button.textContent = label
        button.disabled = false
      }, 1500)
    })
  }
  action('copyPath', 'Copied!')
  action('openFolder', 'Opened')
  document.getElementById('dragHint')?.addEventListener('dragstart', event => {
    event.preventDefault()
    void invoke('startDrag')
  })
})
