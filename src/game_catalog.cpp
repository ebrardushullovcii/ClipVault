#include "game_catalog.h"
#include "config.h"
#include "game_detector.h"
#include "json.hpp"
#include "logger.h"

#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <shlobj.h>

#include <algorithm>
#include <cctype>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <sstream>

namespace clipvault {
namespace {

const IID kIidMMDeviceEnumerator = {
    0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}
};
const CLSID kClsidMMDeviceEnumerator = {
    0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}
};
const IID kIidAudioSessionManager2 = {
    0x77AA99A0, 0x1BD6, 0x484F, {0x8B, 0xC7, 0x2C, 0x65, 0x4C, 0x9A, 0x9B, 0x6F}
};
const IID kIidAudioSessionControl2 = {
    0xBFB7FF88, 0x7239, 0x4FC9, {0x8F, 0xA2, 0x07, 0xC9, 0x50, 0xBE, 0x9C, 0x6D}
};

std::string wide_to_utf8(const wchar_t* wstr, int len = -1)
{
    if (!wstr || (len == 0)) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, 0, wstr, len, nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, wstr, len, out.data(), needed, nullptr, nullptr);
    if (len == -1 && !out.empty() && out.back() == '\0') {
        out.pop_back();
    }
    return out;
}

std::wstring utf8_to_wide(const std::string& str)
{
    if (str.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, 0, str.c_str(), static_cast<int>(str.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, str.c_str(), static_cast<int>(str.size()), out.data(), needed);
    return out;
}

std::string read_reg_string(HKEY root, const wchar_t* subkey, const wchar_t* value_name)
{
    HKEY hkey = nullptr;
    if (RegOpenKeyExW(root, subkey, 0, KEY_READ, &hkey) != ERROR_SUCCESS) {
        return {};
    }
    DWORD type = 0;
    DWORD size = 0;
    std::string result;
    if (RegQueryValueExW(hkey, value_name, nullptr, &type, nullptr, &size) == ERROR_SUCCESS &&
        (type == REG_SZ || type == REG_EXPAND_SZ) && size >= sizeof(wchar_t)) {
        std::wstring buf(size / sizeof(wchar_t) + 1, L'\0');
        if (RegQueryValueExW(hkey, value_name, nullptr, &type, reinterpret_cast<BYTE*>(buf.data()), &size) == ERROR_SUCCESS) {
            result = wide_to_utf8(buf.c_str());
        }
    }
    RegCloseKey(hkey);
    return result;
}

std::string read_reg_string_hkey(HKEY hkey, const wchar_t* value_name)
{
    DWORD type = 0;
    DWORD size = 0;
    if (RegQueryValueExW(hkey, value_name, nullptr, &type, nullptr, &size) != ERROR_SUCCESS ||
        (type != REG_SZ && type != REG_EXPAND_SZ) || size < sizeof(wchar_t)) {
        return {};
    }
    std::wstring buf(size / sizeof(wchar_t) + 1, L'\0');
    if (RegQueryValueExW(hkey, value_name, nullptr, &type, reinterpret_cast<BYTE*>(buf.data()), &size) != ERROR_SUCCESS) {
        return {};
    }
    return wide_to_utf8(buf.c_str());
}

std::string clean_exe_stem(const std::string& exe_name)
{
    std::string stem = exe_name;
    const std::string lower = to_lower_ascii(stem);
    if (lower.size() > 4 && lower.substr(lower.size() - 4) == ".exe") {
        stem.resize(stem.size() - 4);
    }
    // Strip common Unreal/architecture suffixes
    const char* suffixes[] = {
        "-Win64-Shipping", "-win64-shipping",
        "-WinGDK-Shipping", "-wingdk-shipping",
        "_Win64_Shipping", "_x64", "-x64", "_64", "64"
    };
    for (const char* suf : suffixes) {
        const size_t suf_len = std::strlen(suf);
        if (stem.size() > suf_len + 2 &&
            stem.compare(stem.size() - suf_len, suf_len, suf) == 0) {
            stem.resize(stem.size() - suf_len);
            break;
        }
    }
    std::replace(stem.begin(), stem.end(), '_', ' ');
    return stem;
}

std::string read_pe_display_name(const std::string& full_path)
{
    if (full_path.empty()) return {};
    const std::wstring wpath = utf8_to_wide(full_path);
    DWORD handle = 0;
    const DWORD size = GetFileVersionInfoSizeW(wpath.c_str(), &handle);
    if (size == 0 || size > 4 * 1024 * 1024) return {};

    std::vector<BYTE> data(size);
    if (!GetFileVersionInfoW(wpath.c_str(), handle, size, data.data())) return {};

    struct LangCodePage {
        WORD language;
        WORD code_page;
    };
    LangCodePage* translations = nullptr;
    UINT trans_bytes = 0;
    std::vector<LangCodePage> langs;
    if (VerQueryValueW(data.data(), L"\\VarFileInfo\\Translation", reinterpret_cast<void**>(&translations), &trans_bytes) &&
        translations && trans_bytes >= sizeof(LangCodePage)) {
        const size_t count = trans_bytes / sizeof(LangCodePage);
        for (size_t i = 0; i < count; ++i) langs.push_back(translations[i]);
    }
    langs.push_back({0x0409, 0x04B0}); // en-US Unicode fallback
    langs.push_back({0x0409, 0x04E4}); // en-US Windows-1252 fallback

    const wchar_t* keys[] = {L"ProductName", L"FileDescription"};
    for (const wchar_t* key : keys) {
        for (const auto& lang : langs) {
            wchar_t subblock[128]{};
            swprintf(subblock, 128, L"\\StringFileInfo\\%04x%04x\\%ls", lang.language, lang.code_page, key);
            wchar_t* val = nullptr;
            UINT val_len = 0;
            if (VerQueryValueW(data.data(), subblock, reinterpret_cast<void**>(&val), &val_len) &&
                val && val_len > 1) {
                std::string name = wide_to_utf8(val);
                // Trim whitespace
                while (!name.empty() && std::isspace(static_cast<unsigned char>(name.front()))) name.erase(name.begin());
                while (!name.empty() && std::isspace(static_cast<unsigned char>(name.back()))) name.pop_back();
                const std::string lower = to_lower_ascii(name);
                if (!name.empty() &&
                    lower != "bootstrapper" &&
                    lower != "unreal engine" &&
                    lower != "unrealengine" &&
                    lower != "unity" &&
                    lower != "microsoft® windows® operating system" &&
                    lower.find("electron") == std::string::npos) {
                    return name;
                }
            }
        }
    }
    return {};
}

// Read-only on-disk PE import check for DirectX / Vulkan / OpenGL DLLs (no process memory read).
bool pe_imports_graphics_dll(const std::string& full_path)
{
    if (full_path.empty()) return false;
    const std::wstring wpath = utf8_to_wide(full_path);
    HANDLE file = CreateFileW(wpath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;

    LARGE_INTEGER file_size{};
    if (!GetFileSizeEx(file, &file_size) || file_size.QuadPart < 512 || file_size.QuadPart > 512LL * 1024 * 1024) {
        CloseHandle(file);
        return false;
    }

    HANDLE mapping = CreateFileMappingW(file, nullptr, PAGE_READONLY, 0, 0, nullptr);
    if (!mapping) {
        CloseHandle(file);
        return false;
    }

    const BYTE* base = static_cast<const BYTE*>(MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, 0));
    bool found_graphics = false;
    if (base) {
        const size_t total = static_cast<size_t>(file_size.QuadPart);
        const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
        if (dos->e_magic == IMAGE_DOS_SIGNATURE && dos->e_lfanew > 0 &&
            static_cast<size_t>(dos->e_lfanew) + sizeof(DWORD) + sizeof(IMAGE_FILE_HEADER) < total) {
            const DWORD sig = *reinterpret_cast<const DWORD*>(base + dos->e_lfanew);
            if (sig == IMAGE_NT_SIGNATURE) {
                const auto* file_hdr = reinterpret_cast<const IMAGE_FILE_HEADER*>(
                    base + dos->e_lfanew + sizeof(DWORD));
                const BYTE* opt_ptr = reinterpret_cast<const BYTE*>(file_hdr + 1);
                const WORD magic = *reinterpret_cast<const WORD*>(opt_ptr);
                DWORD import_rva = 0;
                if (magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC &&
                    static_cast<size_t>(opt_ptr - base) + sizeof(IMAGE_OPTIONAL_HEADER64) <= total) {
                    const auto* opt64 = reinterpret_cast<const IMAGE_OPTIONAL_HEADER64*>(opt_ptr);
                    if (opt64->NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_IMPORT) {
                        import_rva = opt64->DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].VirtualAddress;
                    }
                } else if (magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC &&
                           static_cast<size_t>(opt_ptr - base) + sizeof(IMAGE_OPTIONAL_HEADER32) <= total) {
                    const auto* opt32 = reinterpret_cast<const IMAGE_OPTIONAL_HEADER32*>(opt_ptr);
                    if (opt32->NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_IMPORT) {
                        import_rva = opt32->DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].VirtualAddress;
                    }
                }

                const auto* sections = reinterpret_cast<const IMAGE_SECTION_HEADER*>(
                    opt_ptr + file_hdr->SizeOfOptionalHeader);
                const WORD num_sections = file_hdr->NumberOfSections;
                auto rva_to_offset = [&](DWORD rva) -> size_t {
                    if (static_cast<size_t>(reinterpret_cast<const BYTE*>(sections + num_sections) - base) > total) {
                        return 0;
                    }
                    for (WORD i = 0; i < num_sections; ++i) {
                        const DWORD va = sections[i].VirtualAddress;
                        const DWORD sz = std::max(sections[i].Misc.VirtualSize, sections[i].SizeOfRawData);
                        if (rva >= va && rva < va + sz) {
                            const size_t off = static_cast<size_t>(rva - va) + sections[i].PointerToRawData;
                            return off < total ? off : 0;
                        }
                    }
                    return 0;
                };

                const size_t import_off = import_rva ? rva_to_offset(import_rva) : 0;
                if (import_off > 0) {
                    const auto* desc = reinterpret_cast<const IMAGE_IMPORT_DESCRIPTOR*>(base + import_off);
                    for (size_t idx = 0; idx < 256; ++idx) {
                        if (import_off + (idx + 1) * sizeof(IMAGE_IMPORT_DESCRIPTOR) > total) break;
                        if (desc[idx].Name == 0) break;
                        const size_t name_off = rva_to_offset(desc[idx].Name);
                        if (name_off == 0 || name_off >= total) continue;
                        size_t max_len = std::min<size_t>(64, total - name_off);
                        std::string dll_name;
                        for (size_t c = 0; c < max_len && base[name_off + c] != '\0'; ++c) {
                            dll_name.push_back(static_cast<char>(std::tolower(base[name_off + c])));
                        }
                        if (dll_name == "d3d11.dll" || dll_name == "d3d12.dll" || dll_name == "d3d9.dll" ||
                            dll_name == "dxgi.dll" || dll_name == "vulkan-1.dll" || dll_name == "opengl32.dll" ||
                            dll_name == "xinput1_3.dll" || dll_name == "xinput1_4.dll" || dll_name == "xinput9_1_0.dll") {
                            found_graphics = true;
                            break;
                        }
                    }
                }
            }
        }
        UnmapViewOfFile(base);
    }

    CloseHandle(mapping);
    CloseHandle(file);
    return found_graphics;
}

const std::unordered_set<std::string>& builtin_excluded_exes()
{
    static const std::unordered_set<std::string> kExcluded = {
        // ClipVault & Windows shell / system
        "clipvault.exe", "explorer.exe", "dwm.exe", "searchhost.exe",
        "shellexperiencehost.exe", "startmenuexperiencehost.exe",
        "applicationframehost.exe", "textinputhost.exe", "lockapp.exe",
        "taskmgr.exe", "cmd.exe", "powershell.exe", "pwsh.exe",
        "windowsterminal.exe", "conhost.exe", "rundll32.exe", "svchost.exe",
        "systemsettings.exe", "msiexec.exe", "regedit.exe", "mmc.exe",
        // Launchers, anti-cheat, crash handlers, redistributables
        "leagueclient.exe", "leagueclientux.exe", "leagueclientuxrender.exe",
        "valorant.exe", "riotclientservices.exe", "riotclientux.exe",
        "riotclientcrashhandler.exe", "riotclientuxrender.exe",
        "steam.exe", "steamwebhelper.exe", "steamservice.exe", "gameoverlayui.exe",
        "epicgameslauncher.exe", "epicwebhelper.exe", "eosoverlayrenderer-win64-shipping.exe",
        "battle.net.exe", "agent.exe", "blizzarderror.exe",
        "upc.exe", "ubisoftconnect.exe", "ubisoftgamelauncher.exe", "ubisoftgamelauncher64.exe",
        "eadesktop.exe", "eabackgroundservice.exe", "ealauncher.exe", "origin.exe",
        "galaxyclient.exe", "galaxyclient helper.exe", "gog.exe",
        "xboxpcapp.exe", "gamingservices.exe", "gamingservicesnet.exe",
        "crashreportclient.exe", "unrealcefsubprocess.exe",
        "unitycrashhandler64.exe", "unitycrashhandler32.exe",
        "easyanticheat_eos.exe", "easyanticheat.exe", "beservice.exe",
        "vgc.exe", "vgb.exe", "vgtray.exe",
        "vc_redist.x64.exe", "vc_redist.x86.exe", "dxsetup.exe",
        "unins000.exe", "uninstall.exe", "setup.exe", "launcher.exe",
        "updater.exe", "bootstrapper.exe", "cefsharp.browsersubprocess.exe",
        // Browsers
        "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe",
        "operagx.exe", "vivaldi.exe", "arc.exe", "zen.exe", "waterfox.exe",
        // Voice & Chat
        "discord.exe", "discordptb.exe", "discordcanary.exe",
        "ts3client_win64.exe", "ts5client_win64.exe", "guilded.exe",
        "mumble.exe", "ventrilo.exe", "slack.exe", "teams.exe", "ms-teams.exe",
        "zoom.exe", "skype.exe", "telegram.exe", "whatsapp.exe",
        // Music & Media
        "spotify.exe", "applemusic.exe", "tidal.exe", "itunes.exe",
        "foobar2000.exe", "musicbee.exe", "winamp.exe", "vlc.exe",
        "mpc-hc64.exe", "mpv.exe", "youtube music desktop app.exe",
        "amazon music.exe", "deezer.exe",
        // Creator / Productivity / Dev tools
        "obs64.exe", "obs32.exe", "streamlabs obs.exe", "voicemoddesktop.exe",
        "soundpad.exe", "wallpaper64.exe", "wallpaper32.exe",
        "code.exe", "cursor.exe", "devenv.exe", "idea64.exe", "rider64.exe",
        "notepad.exe", "notepad++.exe", "winword.exe", "excel.exe", "powerpnt.exe",
        "photoshop.exe", "premiere pro.exe", "afterfx.exe", "blender.exe",
        "nvidia app.exe", "nvidia overlay.exe", "geforce experience.exe",
        "steelseriesgg.exe", "steelseriesggclient.exe", "lghub.exe", "icue.exe",
        "razer synapse 3.exe", "synapse3.exe", "t3code.exe"
    };
    return kExcluded;
}

struct CuratedCatalogSeed {
    const char* executable;
    const char* display_name;
    const char* category;        // voice, music, browser, media
    const char* suggested_track; // voice, music, browser, or ""
    const char* hints[3]; // optional relative path fragments under LocalAppData / AppData / ProgramFiles
};

const std::vector<CuratedCatalogSeed>& curated_catalog_seeds()
{
    static const std::vector<CuratedCatalogSeed> kSeeds = {
        // === Voice Chat & Communication ===
        {"Discord.exe", "Discord", "voice", "voice", {"LocalAppData\\Discord", nullptr, nullptr}},
        {"DiscordPTB.exe", "Discord PTB", "voice", "voice", {"LocalAppData\\DiscordPTB", nullptr, nullptr}},
        {"DiscordCanary.exe", "Discord Canary", "voice", "voice", {"LocalAppData\\DiscordCanary", nullptr, nullptr}},
        {"Vesktop.exe", "Vesktop", "voice", "voice", {"LocalAppData\\Programs\\Vesktop\\Vesktop.exe", nullptr, nullptr}},
        {"ArmCord.exe", "ArmCord", "voice", "voice", {"LocalAppData\\Programs\\ArmCord\\ArmCord.exe", nullptr, nullptr}},
        {"Legcord.exe", "Legcord", "voice", "voice", {"LocalAppData\\Programs\\Legcord\\Legcord.exe", nullptr, nullptr}},
        {"ts3client_win64.exe", "TeamSpeak 3", "voice", "voice", {"ProgramFiles\\TeamSpeak 3 Client\\ts3client_win64.exe", nullptr, nullptr}},
        {"TeamSpeak.exe", "TeamSpeak 5 / 6", "voice", "voice", {"ProgramFiles\\TeamSpeak\\TeamSpeak.exe", nullptr, nullptr}},
        {"ts5client_win64.exe", "TeamSpeak 5 (Legacy)", "voice", "voice", {"ProgramFiles\\TeamSpeak\\ts5client_win64.exe", nullptr, nullptr}},
        {"Guilded.exe", "Guilded", "voice", "voice", {"LocalAppData\\Programs\\Guilded\\Guilded.exe", nullptr, nullptr}},
        {"Mumble.exe", "Mumble", "voice", "voice", {"ProgramFiles\\Mumble\\client\\mumble.exe", "ProgramFilesX86\\Mumble\\mumble.exe", nullptr}},
        {"Ventrilo.exe", "Ventrilo", "voice", "voice", {"ProgramFiles\\Ventrilo\\Ventrilo.exe", nullptr, nullptr}},
        {"Revolt.exe", "Revolt", "voice", "voice", {"LocalAppData\\Programs\\revolt-desktop\\Revolt.exe", nullptr, nullptr}},
        {"Element.exe", "Element", "voice", "voice", {"LocalAppData\\Programs\\element-desktop\\Element.exe", nullptr, nullptr}},
        {"Zoom.exe", "Zoom", "voice", "voice", {"AppData\\Zoom\\bin\\Zoom.exe", "ProgramFiles\\Zoom\\bin\\Zoom.exe", nullptr}},
        {"ms-teams.exe", "Microsoft Teams", "voice", "voice", {"LocalAppData\\Microsoft\\WindowsApps\\ms-teams.exe", nullptr, nullptr}},
        {"Teams.exe", "Microsoft Teams (Classic)", "voice", "voice", {"LocalAppData\\Microsoft\\Teams\\current\\Teams.exe", nullptr, nullptr}},
        {"slack.exe", "Slack", "voice", "voice", {"LocalAppData\\slack\\slack.exe", "ProgramFiles\\Slack\\slack.exe", nullptr}},
        {"Telegram.exe", "Telegram", "voice", "voice", {"AppData\\Telegram Desktop\\Telegram.exe", nullptr, nullptr}},
        {"WhatsApp.exe", "WhatsApp", "voice", "voice", {"LocalAppData\\Microsoft\\WindowsApps\\WhatsApp.exe", nullptr, nullptr}},
        {"WhatsApp.Root.exe", "WhatsApp Desktop", "voice", "voice", {nullptr, nullptr, nullptr}},
        {"Signal.exe", "Signal", "voice", "voice", {"LocalAppData\\Programs\\signal-desktop\\Signal.exe", nullptr, nullptr}},
        {"Skype.exe", "Skype", "voice", "voice", {"ProgramFilesX86\\Microsoft\\Skype for Desktop\\Skype.exe", nullptr, nullptr}},
        {"Viber.exe", "Viber", "voice", "voice", {"LocalAppData\\Viber\\Viber.exe", nullptr, nullptr}},
        {"CiscoCollabHost.exe", "Cisco Webex", "voice", "voice", {"LocalAppData\\Programs\\Cisco Spark\\CiscoCollabHost.exe", nullptr, nullptr}},
        {"Messenger.exe", "Messenger", "voice", "voice", {nullptr, nullptr, nullptr}},

        // === Music & Audio Players ===
        {"Spotify.exe", "Spotify", "music", "music", {"AppData\\Spotify\\Spotify.exe", "LocalAppData\\Microsoft\\WindowsApps\\Spotify.exe", nullptr}},
        {"AppleMusic.exe", "Apple Music", "music", "music", {nullptr, nullptr, nullptr}},
        {"TIDAL.exe", "TIDAL", "music", "music", {"LocalAppData\\TIDAL\\TIDAL.exe", nullptr, nullptr}},
        {"iTunes.exe", "iTunes", "music", "music", {"ProgramFiles\\iTunes\\iTunes.exe", "LocalAppData\\Microsoft\\WindowsApps\\iTunes.exe", nullptr}},
        {"YouTube Music Desktop App.exe", "YouTube Music Desktop", "music", "music", {"LocalAppData\\youtube-music-desktop-app\\YouTube Music Desktop App.exe", nullptr, nullptr}},
        {"YouTube Music.exe", "YouTube Music", "music", "music", {"LocalAppData\\Programs\\youtube-music\\YouTube Music.exe", nullptr, nullptr}},
        {"Amazon Music.exe", "Amazon Music", "music", "music", {"LocalAppData\\Amazon Music\\Amazon Music.exe", nullptr, nullptr}},
        {"Deezer.exe", "Deezer", "music", "music", {"LocalAppData\\Programs\\deezer-desktop\\Deezer.exe", nullptr, nullptr}},
        {"Qobuz.exe", "Qobuz", "music", "music", {"LocalAppData\\Qobuz\\Qobuz.exe", nullptr, nullptr}},
        {"Cider.exe", "Cider", "music", "music", {"LocalAppData\\Programs\\Cider\\Cider.exe", nullptr, nullptr}},
        {"foobar2000.exe", "foobar2000", "music", "music", {"ProgramFiles\\foobar2000\\foobar2000.exe", "ProgramFilesX86\\foobar2000\\foobar2000.exe", nullptr}},
        {"MusicBee.exe", "MusicBee", "music", "music", {"ProgramFilesX86\\MusicBee\\MusicBee.exe", "ProgramFiles\\MusicBee\\MusicBee.exe", nullptr}},
        {"AIMP.exe", "AIMP", "music", "music", {"ProgramFiles\\AIMP\\AIMP.exe", "ProgramFilesX86\\AIMP\\AIMP.exe", nullptr}},
        {"winamp.exe", "Winamp", "music", "music", {"ProgramFilesX86\\Winamp\\winamp.exe", nullptr, nullptr}},
        {"MediaMonkey.exe", "MediaMonkey", "music", "music", {"ProgramFilesX86\\MediaMonkey 5\\MediaMonkey.exe", nullptr, nullptr}},
        {"Plexamp.exe", "Plexamp", "music", "music", {"LocalAppData\\Programs\\Plexamp\\Plexamp.exe", nullptr, nullptr}},
        {"Roon.exe", "Roon", "music", "music", {"LocalAppData\\Roon\\Application\\Roon.exe", nullptr, nullptr}},
        {"audacious.exe", "Audacious", "music", "music", {"ProgramFiles\\Audacious\\bin\\audacious.exe", nullptr, nullptr}},
        {"Microsoft.Media.Player.exe", "Windows Media Player", "music", "music", {nullptr, nullptr, nullptr}},
        {"wmplayer.exe", "Windows Media Player Legacy", "music", "music", {"ProgramFiles\\Windows Media Player\\wmplayer.exe", nullptr, nullptr}},
        {"audacity.exe", "Audacity", "music", "music", {"ProgramFiles\\Audacity\\Audacity.exe", nullptr, nullptr}},
        {"FL64.exe", "FL Studio", "music", "music", {"ProgramFiles\\Image-Line\\FL Studio 2024\\FL64.exe", "ProgramFiles\\Image-Line\\FL Studio 21\\FL64.exe", nullptr}},
        {"reaper.exe", "REAPER", "music", "music", {"ProgramFiles\\REAPER (x64)\\reaper.exe", nullptr, nullptr}},

        // === Web Browsers ===
        {"chrome.exe", "Google Chrome", "browser", "browser", {"ProgramFiles\\Google\\Chrome\\Application\\chrome.exe", "ProgramFilesX86\\Google\\Chrome\\Application\\chrome.exe", "LocalAppData\\Google\\Chrome\\Application\\chrome.exe"}},
        {"msedge.exe", "Microsoft Edge", "browser", "browser", {"ProgramFilesX86\\Microsoft\\Edge\\Application\\msedge.exe", "ProgramFiles\\Microsoft\\Edge\\Application\\msedge.exe", nullptr}},
        {"firefox.exe", "Mozilla Firefox", "browser", "browser", {"ProgramFiles\\Mozilla Firefox\\firefox.exe", "ProgramFilesX86\\Mozilla Firefox\\firefox.exe", nullptr}},
        {"brave.exe", "Brave Browser", "browser", "browser", {"ProgramFiles\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "LocalAppData\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", nullptr}},
        {"opera.exe", "Opera / Opera GX", "browser", "browser", {"LocalAppData\\Programs\\Opera GX\\opera.exe", "LocalAppData\\Programs\\Opera\\opera.exe", nullptr}},
        {"vivaldi.exe", "Vivaldi", "browser", "browser", {"LocalAppData\\Vivaldi\\Application\\vivaldi.exe", "ProgramFiles\\Vivaldi\\Application\\vivaldi.exe", nullptr}},
        {"Arc.exe", "Arc Browser", "browser", "browser", {nullptr, nullptr, nullptr}},
        {"zen.exe", "Zen Browser", "browser", "browser", {"ProgramFiles\\Zen Browser\\zen.exe", "LocalAppData\\Zen Browser\\zen.exe", nullptr}},
        {"floorp.exe", "Floorp", "browser", "browser", {"ProgramFiles\\Ablaze Floorp\\floorp.exe", nullptr, nullptr}},
        {"librewolf.exe", "LibreWolf", "browser", "browser", {"ProgramFiles\\LibreWolf\\librewolf.exe", nullptr, nullptr}},
        {"waterfox.exe", "Waterfox", "browser", "browser", {"ProgramFiles\\Waterfox\\waterfox.exe", nullptr, nullptr}},
        {"thorium.exe", "Thorium", "browser", "browser", {"LocalAppData\\Thorium\\Application\\thorium.exe", nullptr, nullptr}},
        {"browser.exe", "Yandex Browser", "browser", "browser", {"LocalAppData\\Yandex\\YandexBrowser\\Application\\browser.exe", nullptr, nullptr}},
        {"DuckDuckGo.exe", "DuckDuckGo Browser", "browser", "browser", {nullptr, nullptr, nullptr}},
        {"comet.exe", "Comet Browser", "browser", "browser", {"LocalAppData\\Perplexity\\Comet\\Application\\comet.exe", nullptr, nullptr}},
        {"dia.exe", "Dia Browser", "browser", "browser", {nullptr, nullptr, nullptr}},

        // === Media, Video, Streaming & Audio Utilities ===
        {"vlc.exe", "VLC Media Player", "media", "", {"ProgramFiles\\VideoLAN\\VLC\\vlc.exe", "ProgramFilesX86\\VideoLAN\\VLC\\vlc.exe", nullptr}},
        {"mpv.exe", "mpv", "media", "", {nullptr, nullptr, nullptr}},
        {"mpc-hc64.exe", "MPC-HC", "media", "", {"ProgramFiles\\MPC-HC\\mpc-hc64.exe", nullptr, nullptr}},
        {"mpc-be64.exe", "MPC-BE", "media", "", {"ProgramFiles\\MPC-BE x64\\mpc-be64.exe", nullptr, nullptr}},
        {"PotPlayerMini64.exe", "PotPlayer", "media", "", {"ProgramFiles\\DAUM\\PotPlayer\\PotPlayerMini64.exe", nullptr, nullptr}},
        {"Kodi.exe", "Kodi", "media", "", {"ProgramFiles\\Kodi\\kodi.exe", nullptr, nullptr}},
        {"Plex.exe", "Plex Desktop", "media", "", {"ProgramFiles\\Plex\\Plex\\Plex.exe", nullptr, nullptr}},
        {"JellyfinMediaPlayer.exe", "Jellyfin Media Player", "media", "", {"ProgramFiles\\Jellyfin\\Jellyfin Media Player\\JellyfinMediaPlayer.exe", nullptr, nullptr}},
        {"stremio.exe", "Stremio", "media", "", {"LocalAppData\\Programs\\LNV\\Stremio-4\\stremio.exe", nullptr, nullptr}},
        {"Netflix.exe", "Netflix", "media", "", {nullptr, nullptr, nullptr}},
        {"obs64.exe", "OBS Studio", "media", "", {"ProgramFiles\\obs-studio\\bin\\64bit\\obs64.exe", nullptr, nullptr}},
        {"Streamlabs OBS.exe", "Streamlabs Desktop", "media", "", {"ProgramFiles\\Streamlabs OBS\\Streamlabs OBS.exe", nullptr, nullptr}},
        {"XSplit.Core.exe", "XSplit Broadcaster", "media", "", {"ProgramFilesX86\\SplitmediaLabs\\XSplit Broadcaster\\XSplit.Core.exe", nullptr, nullptr}},
        {"VoicemodDesktop.exe", "Voicemod", "media", "voice", {"ProgramFiles\\Voicemod Desktop\\VoicemodDesktop.exe", nullptr, nullptr}},
        {"Voicemod.exe", "Voicemod v3", "media", "voice", {"ProgramFiles\\Voicemod V3\\Voicemod.exe", nullptr, nullptr}},
        {"Soundpad.exe", "Soundpad", "media", "voice", {"ProgramFiles\\Soundpad\\Soundpad.exe", nullptr, nullptr}},
        {"WaveLink.exe", "Elgato Wave Link", "media", "", {"ProgramFiles\\Elgato\\WaveLink\\WaveLink.exe", nullptr, nullptr}},
        {"SteelSeriesSonar.exe", "SteelSeries Sonar", "media", "", {"ProgramFiles\\SteelSeries\\GG\\apps\\sonar\\SteelSeriesSonar.exe", nullptr, nullptr}},
        {"voicemeeter.exe", "Voicemeeter", "media", "", {"ProgramFilesX86\\VB\\Voicemeeter\\voicemeeter.exe", nullptr, nullptr}},
        {"voicemeeterpro.exe", "Voicemeeter Banana", "media", "", {"ProgramFilesX86\\VB\\Voicemeeter\\voicemeeterpro.exe", nullptr, nullptr}},
        {"voicemeeter8.exe", "Voicemeeter Potato", "media", "", {"ProgramFilesX86\\VB\\Voicemeeter\\voicemeeter8.exe", nullptr, nullptr}},
        {"wallpaper64.exe", "Wallpaper Engine", "media", "", {nullptr, nullptr, nullptr}},
        {"Medal.exe", "Medal", "media", "", {"LocalAppData\\Medal\\Medal.exe", nullptr, nullptr}},
        {"TwitchStudio.exe", "Twitch Studio", "media", "", {"AppData\\Twitch Studio\\Bin\\TwitchStudio.exe", nullptr, nullptr}},
        {"Premiere Pro.exe", "Adobe Premiere Pro", "media", "", {nullptr, nullptr, nullptr}},
        {"Resolve.exe", "DaVinci Resolve", "media", "", {"ProgramFiles\\Blackmagic Design\\DaVinci Resolve\\Resolve.exe", nullptr, nullptr}},
        {"CapCut.exe", "CapCut", "media", "", {"LocalAppData\\CapCut\\Apps\\CapCut.exe", nullptr, nullptr}},
        {"blender.exe", "Blender", "media", "", {nullptr, nullptr, nullptr}}
    };
    return kSeeds;
}

std::string resolve_hint_path(const char* hint)
{
    if (!hint) return {};
    std::string s(hint);
    auto replace_prefix = [&](const std::string& token, int csidl) -> bool {
        if (s.rfind(token, 0) == 0) {
            wchar_t buf[MAX_PATH]{};
            if (SUCCEEDED(SHGetFolderPathW(nullptr, csidl, nullptr, 0, buf))) {
                s = wide_to_utf8(buf) + s.substr(token.size());
                return true;
            }
        }
        return false;
    };
    if (!replace_prefix("LocalAppData", CSIDL_LOCAL_APPDATA) &&
        !replace_prefix("AppData", CSIDL_APPDATA) &&
        !replace_prefix("ProgramFilesX86", CSIDL_PROGRAM_FILESX86)) {
        replace_prefix("ProgramFiles", CSIDL_PROGRAM_FILES);
    }
    return s;
}

// Parse simple Valve KeyValues strings ("key" "value") line by line.
std::string unescape_vdf(const std::string& in)
{
    std::string out;
    out.reserve(in.size());
    for (size_t i = 0; i < in.size(); ++i) {
        if (in[i] == '\\' && i + 1 < in.size() && (in[i + 1] == '\\' || in[i + 1] == '"')) {
            out.push_back(in[++i]);
        } else {
            out.push_back(in[i]);
        }
    }
    return out;
}

bool extract_vdf_kv(const std::string& line, std::string& key, std::string& val)
{
    std::vector<std::string> tokens;
    size_t i = 0;
    while (i < line.size()) {
        if (line[i] == '"') {
            ++i;
            std::string tok;
            while (i < line.size() && line[i] != '"') {
                if (line[i] == '\\' && i + 1 < line.size()) {
                    tok.push_back(line[i]);
                    tok.push_back(line[i + 1]);
                    i += 2;
                } else {
                    tok.push_back(line[i++]);
                }
            }
            if (i < line.size() && line[i] == '"') ++i;
            tokens.push_back(unescape_vdf(tok));
        } else {
            ++i;
        }
    }
    if (tokens.size() >= 2) {
        key = to_lower_ascii(tokens[0]);
        val = tokens[1];
        return true;
    }
    return false;
}

bool is_steam_non_game_title(const std::string& name)
{
    const std::string lower = to_lower_ascii(name);
    return lower.find("steamworks common redistributables") != std::string::npos ||
           lower.find("proton ") != std::string::npos ||
           lower.find("steam linux runtime") != std::string::npos ||
           lower == "steamvr" ||
           lower == "wallpaper engine" ||
           lower == "lossless scaling" ||
           lower == "soundpad";
}

} // namespace

std::string to_lower_ascii(std::string s)
{
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return s;
}

std::string normalize_win_path(std::string path)
{
    std::replace(path.begin(), path.end(), '/', '\\');
    while (path.size() > 3 && path.back() == '\\') {
        path.pop_back();
    }
    return to_lower_ascii(path);
}

std::string extract_exe_name(const std::string& full_path)
{
    const size_t pos = full_path.find_last_of("\\/");
    return pos == std::string::npos ? full_path : full_path.substr(pos + 1);
}

std::string get_process_full_path_utf8(DWORD pid)
{
    if (pid == 0) return {};
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return {};
    wchar_t buf[32768]{};
    DWORD size = 32768;
    std::string out;
    if (QueryFullProcessImageNameW(proc, 0, buf, &size) && size > 0) {
        out = wide_to_utf8(buf, static_cast<int>(size));
    }
    CloseHandle(proc);
    return out;
}

std::vector<ActiveAudioSessionInfo> enumerate_audio_sessions()
{
    std::vector<ActiveAudioSessionInfo> results;
    const HRESULT com_hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool com_init = SUCCEEDED(com_hr);

    IMMDeviceEnumerator* enumerator = nullptr;
    HRESULT hr = CoCreateInstance(
        kClsidMMDeviceEnumerator, nullptr, CLSCTX_ALL,
        kIidMMDeviceEnumerator, reinterpret_cast<void**>(&enumerator));
    if (FAILED(hr) || !enumerator) {
        if (com_init) CoUninitialize();
        return results;
    }

    IMMDeviceCollection* devices = nullptr;
    hr = enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &devices);
    if (SUCCEEDED(hr) && devices) {
        UINT dev_count = 0;
        devices->GetCount(&dev_count);
        std::unordered_map<DWORD, size_t> pid_index;

        for (UINT d = 0; d < dev_count; ++d) {
            IMMDevice* device = nullptr;
            if (FAILED(devices->Item(d, &device)) || !device) continue;

            IAudioSessionManager2* mgr = nullptr;
            if (SUCCEEDED(device->Activate(kIidAudioSessionManager2, CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&mgr))) && mgr) {
                IAudioSessionEnumerator* sess_enum = nullptr;
                if (SUCCEEDED(mgr->GetSessionEnumerator(&sess_enum)) && sess_enum) {
                    int count = 0;
                    sess_enum->GetCount(&count);
                    for (int i = 0; i < count; ++i) {
                        IAudioSessionControl* ctrl = nullptr;
                        if (FAILED(sess_enum->GetSession(i, &ctrl)) || !ctrl) continue;

                        AudioSessionState state = AudioSessionStateExpired;
                        ctrl->GetState(&state);
                        if (state == AudioSessionStateActive || state == AudioSessionStateInactive) {
                            IAudioSessionControl2* ctrl2 = nullptr;
                            if (SUCCEEDED(ctrl->QueryInterface(kIidAudioSessionControl2, reinterpret_cast<void**>(&ctrl2))) && ctrl2) {
                                DWORD pid = 0;
                                if (SUCCEEDED(ctrl2->GetProcessId(&pid)) && pid != 0 && pid != GetCurrentProcessId()) {
                                    auto it = pid_index.find(pid);
                                    if (it != pid_index.end()) {
                                        if (state == AudioSessionStateActive) {
                                            results[it->second].active = true;
                                        }
                                    } else {
                                        ActiveAudioSessionInfo info;
                                        info.pid = pid;
                                        info.full_path = get_process_full_path_utf8(pid);
                                        info.executable = extract_exe_name(info.full_path);
                                        info.active = (state == AudioSessionStateActive);
                                        if (!info.executable.empty()) {
                                            pid_index[pid] = results.size();
                                            results.push_back(std::move(info));
                                        }
                                    }
                                }
                                ctrl2->Release();
                            }
                        }
                        ctrl->Release();
                    }
                    sess_enum->Release();
                }
                mgr->Release();
            }
            device->Release();
        }
        devices->Release();
    }

    enumerator->Release();
    if (com_init) CoUninitialize();
    return results;
}

GameCatalog& GameCatalog::instance()
{
    static GameCatalog instance;
    return instance;
}

void GameCatalog::initialize()
{
    if (initialized_) return;

    const ULONGLONG start_ms = GetTickCount64();
    installed_games_.clear();
    install_dir_prefixes_.clear();
    manifest_exe_map_.clear();
    gcs_path_map_.clear();
    gcs_exe_map_.clear();

    scan_steam();
    scan_epic();
    scan_riot();
    scan_gog();
    scan_battlenet();
    scan_xbox();
    scan_game_config_store();

    // Deduplicate installed_games_ by (lowercase name, source)
    std::vector<InstalledGame> deduped;
    std::unordered_set<std::string> seen_games;
    for (auto& g : installed_games_) {
        const std::string key = to_lower_ascii(g.name) + "|" + g.source;
        if (seen_games.insert(key).second) {
            deduped.push_back(std::move(g));
        }
    }
    installed_games_ = std::move(deduped);

    // Sort install dir prefixes longest-first so nested paths match most specific entry.
    std::sort(install_dir_prefixes_.begin(), install_dir_prefixes_.end(),
              [](const auto& a, const auto& b) { return a.first.size() > b.first.size(); });

    initialized_ = true;
    const ULONGLONG elapsed = GetTickCount64() - start_ms;
    LOG_INFO("[GAME_CATALOG] Initialized in " + std::to_string(elapsed) + "ms: " +
             std::to_string(installed_games_.size()) + " launcher games, " +
             std::to_string(gcs_path_map_.size()) + " GameConfigStore entries");
}

void GameCatalog::scan_steam()
{
    std::string steam_root = read_reg_string(HKEY_CURRENT_USER, L"Software\\Valve\\Steam", L"SteamPath");
    if (steam_root.empty()) {
        steam_root = read_reg_string(HKEY_LOCAL_MACHINE, L"SOFTWARE\\WOW6432Node\\Valve\\Steam", L"InstallPath");
    }
    if (steam_root.empty()) {
        steam_root = "C:\\Program Files (x86)\\Steam";
    }
    std::replace(steam_root.begin(), steam_root.end(), '/', '\\');

    std::vector<std::string> library_roots;
    if (std::filesystem::exists(steam_root + "\\steamapps")) {
        library_roots.push_back(steam_root);
    }

    std::ifstream vdf(steam_root + "\\steamapps\\libraryfolders.vdf");
    if (vdf.is_open()) {
        std::string line;
        while (std::getline(vdf, line)) {
            std::string key, val;
            if (extract_vdf_kv(line, key, val) && key == "path" && !val.empty()) {
                std::replace(val.begin(), val.end(), '/', '\\');
                if (std::find(library_roots.begin(), library_roots.end(), val) == library_roots.end()) {
                    library_roots.push_back(val);
                }
            }
        }
    }

    for (const auto& lib : library_roots) {
        const std::filesystem::path steamapps = std::filesystem::path(lib) / "steamapps";
        std::error_code ec;
        if (!std::filesystem::exists(steamapps, ec)) continue;

        for (const auto& entry : std::filesystem::directory_iterator(steamapps, ec)) {
            if (!entry.is_regular_file(ec)) continue;
            const std::string fname = to_lower_ascii(entry.path().filename().string());
            if (fname.rfind("appmanifest_", 0) != 0 || fname.size() < 5 || fname.substr(fname.size() - 4) != ".acf") {
                continue;
            }
            std::ifstream acf(entry.path());
            if (!acf.is_open()) continue;
            std::string name, installdir, line;
            while (std::getline(acf, line)) {
                std::string k, v;
                if (extract_vdf_kv(line, k, v)) {
                    if (k == "name" && name.empty()) name = v;
                    else if (k == "installdir" && installdir.empty()) installdir = v;
                }
            }
            if (name.empty() || installdir.empty() || is_steam_non_game_title(name)) continue;

            std::string full_dir = (steamapps / "common" / installdir).string();
            std::string norm_prefix = normalize_win_path(full_dir) + "\\";
            install_dir_prefixes_.emplace_back(norm_prefix, name);
            installed_games_.push_back({name, "", full_dir, "steam"});
        }
    }
}

void GameCatalog::scan_epic()
{
    const std::filesystem::path manifests_dir = "C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests";
    std::error_code ec;
    if (!std::filesystem::exists(manifests_dir, ec)) return;

    for (const auto& entry : std::filesystem::directory_iterator(manifests_dir, ec)) {
        if (!entry.is_regular_file(ec) || to_lower_ascii(entry.path().extension().string()) != ".item") {
            continue;
        }
        std::ifstream f(entry.path());
        if (!f.is_open()) continue;
        const auto doc = nlohmann::json::parse(f, nullptr, false);
        if (!doc.is_object()) continue;

        const std::string name = doc.value("DisplayName", "");
        const std::string loc = doc.value("InstallLocation", "");
        const std::string launch_exe = doc.value("LaunchExecutable", "");
        if (name.empty() || loc.empty()) continue;

        const std::string exe_only = extract_exe_name(launch_exe);
        const std::string norm_prefix = normalize_win_path(loc) + "\\";
        install_dir_prefixes_.emplace_back(norm_prefix, name);
        if (!exe_only.empty()) {
            const std::string lower_exe = to_lower_ascii(exe_only);
            if (builtin_excluded_exes().count(lower_exe) == 0) {
                manifest_exe_map_[lower_exe] = name;
            }
        }
        installed_games_.push_back({name, exe_only, loc, "epic"});
    }
}

void GameCatalog::scan_riot()
{
    // Scan Riot Games install folders if present on any drive or via RiotClientInstalls.json
    const std::filesystem::path metadata_dir = "C:\\ProgramData\\Riot Games\\Metadata";
    std::error_code ec;
    if (std::filesystem::exists(metadata_dir, ec)) {
        for (const auto& dir : std::filesystem::directory_iterator(metadata_dir, ec)) {
            if (!dir.is_directory(ec)) continue;
            const std::string folder = to_lower_ascii(dir.path().filename().string());
            std::string game_name;
            if (folder.find("valorant") != std::string::npos) game_name = "VALORANT";
            else if (folder.find("league_of_legends") != std::string::npos) game_name = "League of Legends";
            else if (folder.find("bacon") != std::string::npos) game_name = "Legends of Runeterra";
            else if (folder.find("lion") != std::string::npos) game_name = "2XKO";
            if (game_name.empty()) continue;

            for (const auto& file : std::filesystem::directory_iterator(dir.path(), ec)) {
                if (!file.is_regular_file(ec)) continue;
                if (to_lower_ascii(file.path().extension().string()) != ".yaml") continue;
                std::ifstream f(file.path());
                std::string line;
                while (std::getline(f, line)) {
                    const size_t pos = line.find("product_install_full_path:");
                    if (pos != std::string::npos) {
                        std::string path = line.substr(pos + 26);
                        while (!path.empty() && (path.front() == ' ' || path.front() == '"' || path.front() == '\'')) path.erase(path.begin());
                        while (!path.empty() && (path.back() == ' ' || path.back() == '"' || path.back() == '\'' || path.back() == '\r')) path.pop_back();
                        if (!path.empty()) {
                            install_dir_prefixes_.emplace_back(normalize_win_path(path) + "\\", game_name);
                            installed_games_.push_back({game_name, "", path, "riot"});
                        }
                        break;
                    }
                }
            }
        }
    }
}

void GameCatalog::scan_gog()
{
    HKEY root = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\WOW6432Node\\GOG.com\\Games", 0, KEY_READ, &root) != ERROR_SUCCESS) {
        return;
    }
    DWORD idx = 0;
    wchar_t subname[256]{};
    DWORD sublen = 256;
    while (RegEnumKeyExW(root, idx++, subname, &sublen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
        HKEY sub = nullptr;
        if (RegOpenKeyExW(root, subname, 0, KEY_READ, &sub) == ERROR_SUCCESS) {
            const std::string name = read_reg_string_hkey(sub, L"gameName");
            const std::string path = read_reg_string_hkey(sub, L"path");
            const std::string exe = extract_exe_name(read_reg_string_hkey(sub, L"exe"));
            if (!name.empty() && !path.empty()) {
                install_dir_prefixes_.emplace_back(normalize_win_path(path) + "\\", name);
                if (!exe.empty()) {
                    const std::string lower_exe = to_lower_ascii(exe);
                    if (builtin_excluded_exes().count(lower_exe) == 0) {
                        manifest_exe_map_[lower_exe] = name;
                    }
                }
                installed_games_.push_back({name, exe, path, "gog"});
            }
            RegCloseKey(sub);
        }
        sublen = 256;
    }
    RegCloseKey(root);
}

void GameCatalog::scan_battlenet()
{
    HKEY root = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall", 0, KEY_READ, &root) != ERROR_SUCCESS) {
        return;
    }
    DWORD idx = 0;
    wchar_t subname[256]{};
    DWORD sublen = 256;
    while (RegEnumKeyExW(root, idx++, subname, &sublen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
        HKEY sub = nullptr;
        if (RegOpenKeyExW(root, subname, 0, KEY_READ, &sub) == ERROR_SUCCESS) {
            const std::string publisher = to_lower_ascii(read_reg_string_hkey(sub, L"Publisher"));
            if (publisher.find("blizzard") != std::string::npos) {
                const std::string name = read_reg_string_hkey(sub, L"DisplayName");
                const std::string loc = read_reg_string_hkey(sub, L"InstallLocation");
                const std::string lower_name = to_lower_ascii(name);
                if (!name.empty() && !loc.empty() && lower_name.find("battle.net") == std::string::npos) {
                    install_dir_prefixes_.emplace_back(normalize_win_path(loc) + "\\", name);
                    installed_games_.push_back({name, "", loc, "battlenet"});
                }
            }
            RegCloseKey(sub);
        }
        sublen = 256;
    }
    RegCloseKey(root);
}

void GameCatalog::scan_xbox()
{
    char drives[256]{};
    const DWORD len = GetLogicalDriveStringsA(sizeof(drives) - 1, drives);
    for (const char* p = drives; p < drives + len && *p != '\0'; p += std::strlen(p) + 1) {
        const std::filesystem::path xbox_dir = std::filesystem::path(p) / "XboxGames";
        std::error_code ec;
        if (!std::filesystem::exists(xbox_dir, ec)) continue;
        for (const auto& entry : std::filesystem::directory_iterator(xbox_dir, ec)) {
            if (!entry.is_directory(ec)) continue;
            const std::string name = entry.path().filename().string();
            if (name.empty()) continue;
            const std::string dir = entry.path().string();
            install_dir_prefixes_.emplace_back(normalize_win_path(dir) + "\\", name);
            installed_games_.push_back({name, "", dir, "xbox"});
        }
    }
}

void GameCatalog::scan_game_config_store()
{
    HKEY root = nullptr;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, L"System\\GameConfigStore\\Children", 0, KEY_READ, &root) != ERROR_SUCCESS) {
        return;
    }
    DWORD idx = 0;
    wchar_t subname[256]{};
    DWORD sublen = 256;
    while (RegEnumKeyExW(root, idx++, subname, &sublen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
        HKEY sub = nullptr;
        if (RegOpenKeyExW(root, subname, 0, KEY_READ, &sub) == ERROR_SUCCESS) {
            const std::string full_path = read_reg_string_hkey(sub, L"MatchedExeFullPath");
            std::string title = read_reg_string_hkey(sub, L"TitleName");
            if (!full_path.empty()) {
                const std::string norm = normalize_win_path(full_path);
                const std::string exe = extract_exe_name(full_path);
                const std::string exe_lower = to_lower_ascii(exe);
                if (norm.find("\\windows\\") == std::string::npos &&
                    builtin_excluded_exes().count(exe_lower) == 0) {
                    if (title.empty()) {
                        title = read_pe_display_name(full_path);
                    }
                    if (title.empty()) {
                        title = clean_exe_stem(exe);
                    }
                    if (!title.empty()) {
                        gcs_path_map_[norm] = title;
                        if (gcs_exe_map_.find(exe_lower) == gcs_exe_map_.end()) {
                            gcs_exe_map_[exe_lower] = title;
                        }
                    }
                }
            }
            RegCloseKey(sub);
        }
        sublen = 256;
    }
    RegCloseKey(root);
}

bool GameCatalog::is_excluded_from_game_detection(
    const std::string& exe_name,
    const std::string& full_path) const
{
    const std::string exe_lower = to_lower_ascii(exe_name);
    if (exe_lower.empty()) return true;

    // 1. User-ignored executables always win over automatic detection
    const auto& games_cfg = ConfigManager::instance().games();
    for (const auto& ignored : games_cfg.ignored_executables) {
        if (to_lower_ascii(ignored) == exe_lower) return true;
    }

    // 2. PRECEDENCE RULE: Any executable explicitly assigned to a non-game per-app track
    // (e.g. Voice Chat / Music / Browser) is NEVER treated as a Game!
    const auto& audio_cfg = ConfigManager::instance().audio();
    for (const auto& track : audio_cfg.per_app_tracks) {
        if (track.role == "game") continue;
        for (const auto& app : track.apps) {
            if (to_lower_ascii(app) == exe_lower) return true;
        }
    }

    // 3. Built-in launchers, crash handlers, browsers, comms, media, and OS processes
    if (builtin_excluded_exes().count(exe_lower) > 0) return true;

    // 4. Windows system folders
    if (!full_path.empty()) {
        const std::string norm = normalize_win_path(full_path);
        if (norm.find("\\windows\\system32\\") != std::string::npos ||
            norm.find("\\windows\\syswow64\\") != std::string::npos ||
            norm.find("\\windows\\immersivecontrolpanel\\") != std::string::npos) {
            return true;
        }
    }

    return false;
}

bool GameCatalog::check_engine_or_graphics_heuristic(
    const std::string& exe_lower,
    const std::string& full_path,
    bool is_fullscreen,
    bool has_active_audio) const
{
    if (full_path.empty()) return false;
    const std::string norm = normalize_win_path(full_path);

    int cached = -1;
    {
        std::lock_guard<std::mutex> lock(heuristic_mutex_);
        auto it = heuristic_cache_.find(norm);
        if (it != heuristic_cache_.end()) cached = it->second;
    }

    if (cached == -1) {
        cached = 0;
        std::error_code ec;
        const std::filesystem::path exe_fs(utf8_to_wide(full_path));
        const std::filesystem::path dir = exe_fs.parent_path();

        // Strong engine signals (work even in windowed mode!)
        if (std::filesystem::exists(dir / "UnityPlayer.dll", ec)) {
            cached = 1;
        } else if (exe_lower.size() > 18 &&
                   (exe_lower.rfind("-win64-shipping.exe") == exe_lower.size() - 19 ||
                    exe_lower.rfind("-wingdk-shipping.exe") == exe_lower.size() - 20)) {
            cached = 1;
        } else if (std::filesystem::exists(dir / "GodotSharp", ec) ||
                   std::filesystem::exists(dir / "steam_api64.dll", ec) ||
                   std::filesystem::exists(dir / "steam_api.dll", ec) ||
                   std::filesystem::exists(dir / "EOSSDK-Win64-Shipping.dll", ec)) {
            cached = 1;
        } else if (pe_imports_graphics_dll(full_path)) {
            cached = 2; // Requires fullscreen + active audio to avoid matching GPU-accelerated desktop apps
        }

        std::lock_guard<std::mutex> lock(heuristic_mutex_);
        heuristic_cache_[norm] = cached;
    }

    if (cached == 1) return true;
    if (cached == 2 && is_fullscreen && has_active_audio) return true;
    return false;
}

std::string GameCatalog::identify_game(
    const std::string& exe_name,
    const std::string& full_path,
    const std::string& window_title,
    const std::string& window_class,
    bool is_fullscreen,
    bool has_active_audio) const
{
    const std::string exe_lower = to_lower_ascii(exe_name);
    if (exe_lower.empty()) return {};

    // Explicit non-game tracks & user-ignored executables always take precedence!
    if (is_excluded_from_game_detection(exe_name, full_path)) {
        return {};
    }

    // Layer 0: User custom games ("Add as Game" overrides)
    const auto& custom_games = ConfigManager::instance().games().custom_games;
    for (const auto& cg : custom_games) {
        if (to_lower_ascii(cg.executable) == exe_lower) {
            return cg.name.empty() ? clean_exe_stem(exe_name) : cg.name;
        }
    }
    // Also check apps explicitly placed into the "game" per-app track by the user
    for (const auto& track : ConfigManager::instance().audio().per_app_tracks) {
        if (track.role != "game") continue;
        for (const auto& app : track.apps) {
            if (to_lower_ascii(app) == exe_lower) {
                const std::string pe_name = read_pe_display_name(full_path);
                return !pe_name.empty() ? pe_name : clean_exe_stem(exe_name);
            }
        }
    }

    // Special guard for javaw.exe (Minecraft only)
    if (exe_lower == "javaw.exe") {
        if (window_title.find("Minecraft") != std::string::npos ||
            window_class == "LWJGL" || window_class == "GLFW30") {
            return "Minecraft";
        }
        return {};
    }

    // Layer 3 (exact precision): bundled games_database.json (exact case-insensitive match)
    if (GameDatabase::instance().is_loaded()) {
        for (const auto& game : GameDatabase::instance().games()) {
            for (const auto& proc : game.process_names) {
                if (to_lower_ascii(proc) == exe_lower) {
                    return game.name;
                }
            }
        }
    }

    // Layer 1: Local launcher manifests (Steam, Epic, Riot, GOG, Battle.net, Xbox)
    if (!full_path.empty()) {
        const std::string norm = normalize_win_path(full_path);
        for (const auto& prefix : install_dir_prefixes_) {
            if (norm.rfind(prefix.first, 0) == 0) {
                return prefix.second;
            }
        }
    }
    {
        auto it = manifest_exe_map_.find(exe_lower);
        if (it != manifest_exe_map_.end()) {
            return it->second;
        }
    }

    // Layer 2: Windows GameConfigStore
    if (!full_path.empty()) {
        const std::string norm = normalize_win_path(full_path);
        auto it = gcs_path_map_.find(norm);
        if (it != gcs_path_map_.end()) {
            return it->second;
        }
    }
    {
        auto it = gcs_exe_map_.find(exe_lower);
        if (it != gcs_exe_map_.end()) {
            return it->second;
        }
    }

    // Layer 4: No-injection engine/binary heuristics (Unity, Unreal, Steamworks/EOS SDK, fullscreen + audio + DX/Vulkan)
    if (check_engine_or_graphics_heuristic(exe_lower, full_path, is_fullscreen, has_active_audio)) {
        std::string name = read_pe_display_name(full_path);
        if (name.empty() && !window_title.empty() && window_title.size() <= 60) {
            name = window_title;
        }
        if (name.empty()) {
            name = clean_exe_stem(exe_name);
        }
        return name;
    }

    return {};
}

bool GameCatalog::is_game_when_fullscreen_with_sound(
    const std::string& exe_name,
    const std::string& full_path) const
{
    const std::string exe_lower = to_lower_ascii(exe_name);
    return !is_excluded_from_game_detection(exe_name, full_path) &&
        !check_engine_or_graphics_heuristic(exe_lower, full_path, false, false) &&
        check_engine_or_graphics_heuristic(exe_lower, full_path, true, true);
}

std::string GameCatalog::friendly_app_name(
    const std::string& exe_name,
    const std::string& full_path) const
{
    const std::string lower = to_lower_ascii(exe_name);
    for (const auto& seed : curated_catalog_seeds()) {
        if (to_lower_ascii(seed.executable) == lower) {
            return seed.display_name;
        }
    }
    const std::string pe_name = read_pe_display_name(full_path);
    if (!pe_name.empty()) return pe_name;
    return clean_exe_stem(exe_name);
}

std::string GameCatalog::app_category(const std::string& exe_name) const
{
    const std::string lower = to_lower_ascii(exe_name);
    for (const auto& seed : curated_catalog_seeds()) {
        if (to_lower_ascii(seed.executable) == lower) {
            return seed.category;
        }
    }
    return "other";
}

namespace {

struct LocalInstalledScan {
    std::unordered_set<std::string> detected_exes;
    std::unordered_set<std::string> installed_display_names_lower;
    // Extra non-curated installed desktop apps discovered via Registry Uninstall / App Paths
    std::vector<CuratedAppInfo> extra_installed;
};

bool is_junk_installed_exe(const std::string& exe_lower, const std::string& disp_lower)
{
    if (exe_lower.size() <= 4 || exe_lower.substr(exe_lower.size() - 4) != ".exe") return true;
    static const char* kBadExeSubstrings[] = {
        "unins", "uninstall", "setup", "install", "update", "updater", "helper",
        "crash", "report", "redist", "vcredist", "vc_redist", "dxsetup",
        "msiexec", "cmd.exe", "powershell", "pwsh", "conhost", "rundll32",
        "regsvr32", "clipvault", "service", "daemon", "agent", "bootstrap",
        "launcher", "node.exe", "python", "javaw", "java.exe", "git", "mingw",
        "gcc", "clang", "cmake", "ninja", "msbuild", "dotnet", "7z", "winrar"
    };
    for (const char* bad : kBadExeSubstrings) {
        if (exe_lower.find(bad) != std::string::npos) return true;
    }
    static const char* kBadDispSubstrings[] = {
        "microsoft visual c++", "windows sdk", "windows driver", "nvidia graphics",
        "nvidia physx", "nvidia hd audio", "nvidia usbc", "nvidia frameview",
        "realtek", "intel(", "amd ", "vulkan run time", "openal", "directx",
        "update for", "security update", "runtime", "redistributable", "driver"
    };
    for (const char* bad : kBadDispSubstrings) {
        if (disp_lower.find(bad) != std::string::npos) return true;
    }
    return false;
}

LocalInstalledScan scan_local_installed_apps(
    const std::unordered_set<std::string>& running_exes_lower)
{
    LocalInstalledScan scan;
    scan.detected_exes = running_exes_lower;

    std::unordered_set<std::string> curated_exes;
    for (const auto& seed : curated_catalog_seeds()) {
        curated_exes.insert(to_lower_ascii(seed.executable));
    }

    std::unordered_set<std::string> seen_extra;

    // 1. Registry App Paths
    auto scan_app_paths = [&](HKEY root) {
        HKEY key = nullptr;
        if (RegOpenKeyExW(root, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths", 0, KEY_READ, &key) != ERROR_SUCCESS) {
            return;
        }
        DWORD idx = 0;
        wchar_t sub[256]{};
        DWORD len = 256;
        while (RegEnumKeyExW(key, idx++, sub, &len, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
            scan.detected_exes.insert(to_lower_ascii(wide_to_utf8(sub)));
            len = 256;
        }
        RegCloseKey(key);
    };
    scan_app_paths(HKEY_LOCAL_MACHINE);
    scan_app_paths(HKEY_CURRENT_USER);

    // 2. Microsoft Store / MSIX aliases in %LOCALAPPDATA%\Microsoft\WindowsApps
    {
        wchar_t local_buf[MAX_PATH]{};
        if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, local_buf))) {
            std::error_code ec;
            const std::filesystem::path winapps = std::filesystem::path(local_buf) / "Microsoft" / "WindowsApps";
            if (std::filesystem::exists(winapps, ec)) {
                for (const auto& entry : std::filesystem::directory_iterator(winapps, ec)) {
                    if (ec) break;
                    const std::string fname = entry.path().filename().string();
                    const std::string lower = to_lower_ascii(fname);
                    if (lower.size() > 4 && lower.substr(lower.size() - 4) == ".exe") {
                        scan.detected_exes.insert(lower);
                    }
                }
            }
        }
    }

    // 3. Registry Uninstall keys (DisplayName + DisplayIcon executable)
    auto scan_uninstall = [&](HKEY root, const wchar_t* path) {
        HKEY key = nullptr;
        if (RegOpenKeyExW(root, path, 0, KEY_READ, &key) != ERROR_SUCCESS) return;
        DWORD idx = 0;
        wchar_t sub[256]{};
        DWORD len = 256;
        while (RegEnumKeyExW(key, idx++, sub, &len, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
            HKEY subkey = nullptr;
            if (RegOpenKeyExW(key, sub, 0, KEY_READ, &subkey) == ERROR_SUCCESS) {
                const std::string disp = read_reg_string_hkey(subkey, L"DisplayName");
                const std::string disp_lower = to_lower_ascii(disp);
                if (!disp_lower.empty()) scan.installed_display_names_lower.insert(disp_lower);

                const std::string icon = read_reg_string_hkey(subkey, L"DisplayIcon");
                if (!icon.empty()) {
                    std::string cleaned = icon;
                    const size_t comma = cleaned.find(',');
                    if (comma != std::string::npos) cleaned.resize(comma);
                    while (!cleaned.empty() && (cleaned.front() == '"' || cleaned.front() == ' ')) cleaned.erase(cleaned.begin());
                    while (!cleaned.empty() && (cleaned.back() == '"' || cleaned.back() == ' ')) cleaned.pop_back();
                    const std::string exe_orig = extract_exe_name(cleaned);
                    const std::string exe_lower = to_lower_ascii(exe_orig);
                    if (exe_lower.size() > 4 && exe_lower.substr(exe_lower.size() - 4) == ".exe") {
                        scan.detected_exes.insert(exe_lower);
                        if (!curated_exes.count(exe_lower) &&
                            !seen_extra.count(exe_lower) &&
                            !disp.empty() && disp.size() <= 48 &&
                            !is_junk_installed_exe(exe_lower, disp_lower)) {
                            std::error_code ec;
                            if (std::filesystem::exists(utf8_to_wide(cleaned), ec)) {
                                seen_extra.insert(exe_lower);
                                scan.extra_installed.push_back({exe_orig, disp, "other", "", true});
                            }
                        }
                    }
                }
                RegCloseKey(subkey);
            }
            len = 256;
        }
        RegCloseKey(key);
    };
    scan_uninstall(HKEY_CURRENT_USER, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
    scan_uninstall(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
    scan_uninstall(HKEY_LOCAL_MACHINE, L"SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall");

    return scan;
}

bool is_seed_installed(const CuratedCatalogSeed& seed, const LocalInstalledScan& scan)
{
    const std::string exe_lower = to_lower_ascii(seed.executable);
    if (scan.detected_exes.count(exe_lower) > 0) return true;

    std::error_code ec;
    for (const char* hint : seed.hints) {
        if (!hint) continue;
        const std::string resolved = resolve_hint_path(hint);
        if (!resolved.empty() && std::filesystem::exists(resolved, ec)) {
            return true;
        }
    }

    const std::string disp_lower = to_lower_ascii(seed.display_name);
    if (disp_lower.size() >= 4) {
        for (const auto& reg_name : scan.installed_display_names_lower) {
            if (reg_name == disp_lower || reg_name.find(disp_lower) != std::string::npos) {
                return true;
            }
        }
    }
    return false;
}

} // anonymous namespace

std::vector<CuratedAppInfo> GameCatalog::detect_installed_curated_apps(
    const std::unordered_set<std::string>& running_exes_lower) const
{
    const LocalInstalledScan scan = scan_local_installed_apps(running_exes_lower);

    std::vector<CuratedAppInfo> out;
    std::unordered_set<std::string> seen;

    for (const auto& seed : curated_catalog_seeds()) {
        if (is_seed_installed(seed, scan)) {
            const std::string lower = to_lower_ascii(seed.executable);
            if (seen.insert(lower).second) {
                out.push_back({seed.executable, seed.display_name, seed.category, seed.suggested_track, true});
            }
        }
    }

    // Append clean non-curated desktop apps found on this PC (excluding known games so games stay in Game Detection)
    std::vector<CuratedAppInfo> extras;
    for (const auto& app : scan.extra_installed) {
        const std::string lower = to_lower_ascii(app.executable);
        if (seen.count(lower) > 0) continue;
        if (manifest_exe_map_.count(lower) > 0 || gcs_exe_map_.count(lower) > 0) continue;
        seen.insert(lower);
        extras.push_back(app);
    }
    std::sort(extras.begin(), extras.end(), [](const CuratedAppInfo& a, const CuratedAppInfo& b) {
        return to_lower_ascii(a.display_name) < to_lower_ascii(b.display_name);
    });
    for (auto& e : extras) {
        out.push_back(std::move(e));
    }

    return out;
}

std::vector<CuratedAppInfo> GameCatalog::get_full_curated_catalog(
    const std::unordered_set<std::string>& running_exes_lower) const
{
    const LocalInstalledScan scan = scan_local_installed_apps(running_exes_lower);

    std::vector<CuratedAppInfo> out;
    out.reserve(curated_catalog_seeds().size());
    for (const auto& seed : curated_catalog_seeds()) {
        const bool installed = is_seed_installed(seed, scan);
        out.push_back({seed.executable, seed.display_name, seed.category, seed.suggested_track, installed});
    }
    return out;
}

} // namespace clipvault
