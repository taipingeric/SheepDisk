# SheepDisk

看看是誰佔了硬碟空間，再把不要的東西刪掉。支援 Windows 和 macOS。

- 多層圓餅圖：中心是目前的資料夾，每往外一圈就深入一層。
- 點一下資料夾就放大。點中心回到上一層。
- 把不要的東西拖進待刪籃，或按 `+`。確認後才會刪除。
- 可以移到資源回收筒（垃圾桶），或永久刪除。永久刪除大資料夾時，資料夾馬上消失，空間在背景釋放。
- 系統檔案和重要資料夾不能刪除。
- 按空白鍵預覽檔案。按右鍵可以複製完整路徑。
- 可以選擇用系統管理員權限掃描。Windows 會直接讀檔案總表，快很多；Mac 只快一點。只有掃描會用到這個權限。
- Mac：查看並刪除時光機快照，也能看「系統資料」用了什麼。
- 21 種語言。文字在 `src/locales`，每種語言一個檔案。

## 開發

需要 Node.js 22.12 以上，以及 [Rust](https://rustup.rs)（用來編譯快速掃描程式；沒有的話會改用比較慢的 JavaScript 掃描）。

```
npm install
npm run build:native  # 編譯快速掃描程式
npm start          # 打開程式
npm test           # 測試掃描、刪除和保護規則
npm run test:ui    # 操作真的視窗，截圖存在 dist/ui-test
npm run dist       # 打包，安裝檔存在 dist/installers
```

GitHub Actions 會在 Windows 和 macOS 上測試並打包。安裝檔在每次執行結果的 Artifacts 裡。

安裝檔還沒有付費的開發者簽章，所以第一次打開時系統會警告。
