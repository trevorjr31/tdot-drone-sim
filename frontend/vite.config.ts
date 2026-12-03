import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

// Cesium loads Workers, Assets, Widgets CSS and ThirdParty code at runtime
// from a base URL, so we copy them out of node_modules and serve them at /cesium.
// The base URL itself is set in src/cesium/setup.ts.
const cesiumSource = 'node_modules/cesium/Build/Cesium'
const cesiumBaseUrl = 'cesium'
// The plugin keeps the source folders under dest; strip node_modules/cesium/Build/Cesium so
// Assets etc. land at /cesium/Assets, not /cesium/node_modules/cesium/Build/Cesium/Assets.
const rename = { stripBase: cesiumSource.split('/').length }

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: [
        { src: `${cesiumSource}/ThirdParty`, dest: cesiumBaseUrl, rename },
        { src: `${cesiumSource}/Workers`, dest: cesiumBaseUrl, rename },
        { src: `${cesiumSource}/Assets`, dest: cesiumBaseUrl, rename },
        { src: `${cesiumSource}/Widgets`, dest: cesiumBaseUrl, rename },
      ],
    }),
  ],
})
