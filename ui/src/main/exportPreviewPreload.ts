/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

// Keep the preview script-free and expose no bridge to page content.
window.addEventListener('DOMContentLoaded', () => {
  const filePath = decodeURIComponent(document.body.dataset.path ?? '')
  const action = (id: string, feedback: string) => {
    const button = document.getElementById(id) as HTMLButtonElement
    const label = button.textContent
    button.addEventListener('click', () => {
      ipcRenderer.send('export:' + id, filePath)
      button.textContent = feedback
      setTimeout(() => {
        button.textContent = label
      }, 1500)
    })
  }
  action('copyPath', 'Copied!')
  action('openFolder', 'Opened')
  document.getElementById('dragHint')?.addEventListener('dragstart', event => {
    event.preventDefault()
    ipcRenderer.send('export:startDrag', filePath)
  })
})
