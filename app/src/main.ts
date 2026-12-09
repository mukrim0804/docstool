import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { initLocaleSync } from './i18n'
import './style.css'

initLocaleSync()
createApp(App).use(createPinia()).mount('#app')

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => {})
  })
}
