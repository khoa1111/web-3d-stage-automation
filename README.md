# Stage LED Mapping Tool

Website hoàn chỉnh để **đọc file 3D phối cảnh sân khấu (xuất từ SketchUp)**, **chọn các tấm LED** trong khung 3D, rồi **bố trí lại các tấm LED đó trên mặt phẳng 2D** để khớp với mapled (sơ đồ pixel) đã được nhà cung cấp LED chuyển sang.

Dự án là một trang web tĩnh, chạy hoàn toàn trên trình duyệt — không cần backend, không cần build step. Chỉ cần serve thư mục bằng bất kỳ HTTP server nào.

---

## 1. Tính năng chính

- **Import file 3D từ SketchUp** ở các định dạng phổ thông SketchUp xuất ra:
  `.gltf` / `.glb` (khuyến nghị), `.dae` (Collada – mặc định của SketchUp), `.obj`, `.fbx`.
  > Có thể mở trực tiếp file `.skp`. Trình duyệt dùng OpenSKP để chuyển file sang GLB ngay trên thiết bị; dự án có kèm mô hình sẽ lưu bản GLB đã chuyển đổi.
- **3D Viewer** với điều khiển quỹ đạo (xoay, pan, zoom), preset camera (Front / Top / Left / Right / Iso), bật/tắt lưới và wireframe.
- **Click-to-select**: click thẳng vào tấm LED trong khung 3D để đánh dấu thành "LED panel".
- **Tự động phát hiện LED** dựa trên tên object / material.
- **Cây đối tượng** với **checkbox + Shift** để chọn nhiều cùng lúc (như Finder/Explorer).
- **2D Mapping editor** trên canvas: drag, resize 8 hướng, xoay, snap-to-grid.
- **Marquee selection**: kéo chuột trên vùng trống để chọn nhiều LED bằng khung chữ nhật.
- **Mapled hỗ trợ ảnh và video**: chế độ **Preview** chiếu video lên các tấm LED, có **Mask** để tô tối khu vực ngoài LED.
- **Nguồn Mapled trực tiếp (Live)**: ngoài file cục bộ, nút Mapled mở menu chọn nguồn: **Camera / thiết bị thu** (dùng NDI qua "virtual webcam") và **WebRTC / WHEP** (ví dụ MediaMTX). URL WHEP được lưu trong dự án nên mở link chia sẻ sẽ tự kết nối lại để xem trực tiếp (xem mục 8).
- **Scene (cảnh)**: mỗi scene giữ một bộ media riêng cho các nhóm LED; nút **+** tạo scene mới (sao chép scene hiện tại), menu scene có nút **×** để xoá. Khi lưu dự án, **tất cả scene** đều được lưu (kể cả media khi lưu "kèm asset").
- **Undo Ctrl+Z / Cmd+Z** (lưu 5 bước gần nhất).
- **Lưu / Mở dự án trong trình duyệt** (localStorage), tự động lưu phiên hiện tại để mở lại sau.
- **Lưu nâng cao** (Ctrl/Cmd+click nút Lưu): xuất bản dự án + asset lên Cloudflare để mở qua link công khai `/<slug>`, kèm trang **Admin** quản lý & thống kê lượt xem (xem mục 7).
- **Âm thanh theo nhóm**: mỗi nhóm LED có nút bật/tắt âm thanh riêng (mặc định tắt). Có thể bật âm thanh nhiều nhóm cùng lúc.
- **UVW mô hình**: trong tab 2D, nút **UVW mô hình** cho phép nhóm dùng tọa độ UVW sẵn có của mô hình 3D thay cho phép chiếu phẳng.
- **Chia sẻ (Share)**: nút **Chia sẻ** cạnh **Lưu** / **Dự án** — lưu mọi thay đổi rồi tạo link chia sẻ (đặt tên *duy nhất* + slug, chọn **Chỉ xem** / **Chỉnh sửa**, xem trước link + ảnh thumbnail của khung 3D, thanh tiến trình khi tải lên, tự sao chép link và mở lại trang ở chế độ chỉnh sửa). Khi đang ở một link chia sẻ thì chỉ đổi được quyền truy cập.
- **Tự động chiếu vị trí 2D từ 3D**.
- **Tính toán pixel** theo pixel pitch (mm) và kích thước thật (mm).
- **Drag & drop**: thả file 3D / ảnh / video vào trang là tự động xử lý.
- **Phím tắt**: `Ctrl+Z` undo · `Ctrl+S` lưu · `Ctrl+O` mở · `1` 3D · `2` 2D · `V` select · `H` pan · `F/T/L/R/I` camera · `Space` fit · `R` xoay 90° · `Del` bỏ chọn LED · `Esc` clear selection.

---

## 2. Cách chạy

Vì site dùng ES module + import map nên cần serve qua HTTP (không mở trực tiếp file://).

```bash
# Lựa chọn 1: Python
python3 -m http.server 8080

# Lựa chọn 2: Node
npx serve .

# Lựa chọn 3: PHP
php -S localhost:8080
```

Mở trình duyệt vào <http://localhost:8080>.

> Yêu cầu trình duyệt hỗ trợ ES modules + WebGL2 (Chrome/Edge/Firefox/Safari mới).

---

## 3. Quy trình sử dụng

1. **Chuẩn bị mô hình**: lưu file `.skp` trong SketchUp hoặc dùng bản xuất `.glb`, `.gltf`, `.dae`, `.obj` hay `.fbx`.
2. **Import vào website**: kéo thả mô hình vào trang hoặc bấm **📂 Mở file 3D**.
3. **Chọn các tấm LED**:
   - Click trực tiếp vào tấm LED trong khung 3D, hoặc
   - Bấm **🔎 Tự động phát hiện LED** ở sidebar trái, hoặc
   - Dùng **checkbox + Shift** trong cây đối tượng để chọn nhiều cùng lúc.
4. **Tải mapled tham chiếu** (ảnh hoặc video): bấm **🖼️ Mapled / Video**.
5. **Chuyển sang tab "2D Mapping"** và:
   - Bấm **⊞ Tự sắp theo 3D** để có layout khởi tạo từ vị trí 3D.
   - Drag / resize / xoay từng tấm, hoặc kéo marquee để chọn nhiều LED cùng lúc.
   - Bấm **▶ Preview** để xem video chiếu lên các LED, **◐ Mask** để tô tối khu vực ngoài.
6. **Lưu dự án**: bấm **💾 Lưu dự án** (Ctrl+S) để lưu vào trình duyệt. Mở lại bằng **📁 Mở dự án** (Ctrl+O). Phiên hiện tại được tự động lưu, nếu đóng tab thì lần sau mở sẽ có lựa chọn khôi phục.

---

## 4. Cấu trúc dự án

```
.
├── index.html              # Markup chính + import map cho three.js
├── assets/
│   └── FS_wth_favicon.svg  # Logo công ty / favicon
├── styles/
│   └── main.css            # Toàn bộ style (dark UI)
├── src/
│   ├── main.js             # Bootstrap + wiring
│   ├── fileLoader.js       # Loader cho skp/glb/gltf/obj/dae/fbx
│   ├── viewer3d.js         # Three.js scene, picking, camera presets
│   ├── editor2d.js         # Canvas 2D editor (drag/resize/rotate/marquee/preview)
│   ├── ledManager.js       # State LED + serialize/restore + auto-arrange
│   ├── ui.js               # Object tree (checkbox), LED list, properties, stats
│   ├── undoStack.js        # Undo Ctrl+Z (5 bước)
│   ├── sectionsManager.js  # Lưu / mở dự án localStorage + auto-save
│   └── utils.js            # Helpers chung (toast, file I/O, màu…)
└── README.md
```

---

## 5. Định dạng dự án (lưu trong localStorage)

Mỗi dự án lưu dưới khoá `fs.stage.project.<encodedName>`. Phiên hiện tại tự động lưu vào `fs.stage.autosave.current` mỗi khi có thay đổi (debounced 500ms).

```jsonc
{
  "v": 1,
  "name": "Sân khấu Gala 2026",
  "savedAt": "2026-05-01T10:11:12.000Z",
  "ledCount": 6,
  "pixelPitch": 3.9,
  "selection": ["led_xxxxx"],
  "leds": [
    {
      "id": "led_xxxxx",
      "meshUuid": "abc-123",
      "name": "LED_Main_Back",
      "color": "hsl(210, 75%, 55%)",
      "realW": 12000, "realH": 6000,
      "pixelW": 3072, "pixelH": 1536,
      "pixelPitch": 3.9,
      "world": { "cx": 0, "cy": 4, "cz": -5, "rx": 0, "ry": 0, "rz": 0, "sx": 12, "sy": 6, "sz": 0.15 },
      "map2d": { "x": 60, "y": 60, "w": 1200, "h": 600, "rotation": 0 }
    }
  ],
  "view": {
    "scale": 1, "tx": 0, "ty": 0,
    "mapledPos": {"x":60,"y":60,"scale":1}, "opacity": 0.6,
    "camera": {
      "fov": 45,
      "position": {"x":22,"y":18,"z":22},
      "target": {"x":0,"y":0,"z":0},
      "quaternion": {"x":0,"y":0,"z":0,"w":1}
    }
  }
}
```

> Ảnh / video mapled **không** được lưu trong dự án (để tiết kiệm dung lượng). Khi mở lại dự án, hãy nạp lại file mapled nếu cần.

---

## 6. Ghi chú kỹ thuật

- Three.js được nạp qua CDN (`unpkg.com/three@0.161.0`). Có thể chuyển sang bản tự host bằng cách đổi `importmap` trong `index.html`.
- Canvas 2D dùng `devicePixelRatio` để render sắc nét trên màn hình HiDPI.
- Pixel resolution được tính lại tự động từ `realW / pixelPitch`. Khi user resize tấm LED bằng tay trong 2D, kích thước thật cũng được suy ra theo tỷ lệ 100 px = 1 m (mặc định của canvas).
- Không có dependency npm cho phần frontend — toàn bộ là static HTML/CSS/JS. Có thể deploy lên GitHub Pages, S3, Netlify… nhưng tính năng **Lưu nâng cao** (mục 7) cần backend Cloudflare.

---

## 7. Lưu nâng cao + trang Admin (Cloudflare)

Ngoài việc tải file `.fsp` về máy, dự án có thể **xuất bản (publish)** lên kho lưu trữ dùng chung để mở qua link công khai dạng `https://stage-preview.felic.studio/saved-01`.

- **Xuất bản:** **Ctrl/Cmd + click** vào nút **💾 Lưu dự án** (hoặc `Ctrl+Shift+S`). Nhập tên + slug, dự án và toàn bộ asset (model 3D, ảnh/video từng nhóm) sẽ được lưu lên server. File `.fsp` được lưu gọn (lean) còn asset lưu tách riêng — không nhúng base64.
- **Mở link:** truy cập `/<slug>` (vd `/saved-01`) sẽ tự động tải editor kèm dự án + asset.
- **Trang Admin:** `/admin` — đăng nhập bằng tài khoản admin để:
  - Xem danh sách dự án (bật/tắt, đổi tên, đổi slug, xoá — xoá sẽ gỡ luôn file trong R2).
  - Tải lên thủ công một file `.fsp` (+ asset) để tạo save mới.
  - Xem **biểu đồ lượt xem theo ngày** (rê chuột vào một ngày để xem lượt xem từng dự án + tổng ngày đó), **thumbnail** từng dự án, **ngày truy cập gần nhất**, và **thanh dung lượng** (giới hạn 10GB).

> **Vòng đời lưu trữ:** dự án **không được truy cập trong 3 tháng** sẽ **tự động xóa** kèm toàn bộ dữ liệu (cron hằng ngày — xem `triggers.crons` trong `wrangler.jsonc` và `scheduled()` trong `worker.js`; cũng dọn dẹp khi admin mở danh sách). Trong trang Admin, dự án **quá 2 tháng** không truy cập đổi tên sang **màu cam**, và **trước khi xóa 7 ngày** sang **màu đỏ** — rê chuột để xem ngày xóa dự kiến.

### Kiến trúc

| Thành phần | Vai trò |
|---|---|
| **Cloudflare Workers** (`worker.js`) | API + định tuyến `/<slug>` + phục vụ asset tĩnh (`ASSETS`) |
| **R2** (`BUCKET`, bucket `stage-assets`) | Lưu `project.fsp`, file asset, và `meta.json` (metadata + lượt xem) theo prefix `saves/<slug>/` |
| Secrets | `ADMIN_USER`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` |

> Không dùng D1 — toàn bộ metadata (tên, bật/tắt, lượt xem theo ngày) lưu trong `saves/<slug>/meta.json` trên R2.

> **Tải tệp lớn:** asset (model 3D, ảnh/video) được trình duyệt tải **thẳng lên R2** qua presigned URL (SigV4), không đi qua Worker — nên không bị giới hạn 100MB request body / 128MB RAM của Worker (hỗ trợ tới ~5GB/tệp). Vì vậy cần 4 secret `R2_*` và một quy tắc **CORS** trên bucket (xem dưới).

### Tài khoản admin

Không có user/password mặc định — bạn tự cấu hình qua 3 secret ở trên:

- `ADMIN_USER` — tên đăng nhập (vd `admin`).
- `ADMIN_PASSWORD_HASH` — **hash** của mật khẩu (không bao giờ lưu mật khẩu thô). Tạo bằng:
  ```bash
  node scripts/hash-password.mjs 'mật-khẩu-của-bạn'   # in ra pbkdf2$...$...$...
  ```
- `SESSION_SECRET` — chuỗi ngẫu nhiên dài để ký cookie phiên đăng nhập (vd `openssl rand -hex 32`).

Đăng nhập tại `/admin` bằng `ADMIN_USER` + mật khẩu thô.

### Triển khai lần đầu

```bash
# 1. Tạo bucket R2 (tên phải trùng phạm vi của R2 API token)
wrangler r2 bucket create stage-assets

# 2. Đặt secrets đăng nhập
echo "admin"                          | wrangler secret put ADMIN_USER
node scripts/hash-password.mjs 'mật-khẩu-của-bạn' | wrangler secret put ADMIN_PASSWORD_HASH
openssl rand -hex 32                  | wrangler secret put SESSION_SECRET

# 3. Đặt secrets R2 (lấy từ R2 → Manage R2 API Tokens → S3 credentials)
echo "<account-id>"        | wrangler secret put R2_ACCOUNT_ID        # <id> trong <id>.r2.cloudflarestorage.com
echo "<access-key-id>"     | wrangler secret put R2_ACCESS_KEY_ID
echo "<secret-access-key>" | wrangler secret put R2_SECRET_ACCESS_KEY
echo "stage-assets" | wrangler secret put R2_BUCKET_NAME

# 4. Đặt CORS cho bucket để trình duyệt PUT thẳng lên R2 (xem cors.json)
wrangler r2 bucket cors put stage-assets --file cors.json

# 5. Deploy
wrangler deploy
#    rồi thêm domain stage-preview.felic.studio trong dashboard Workers.
```

**CORS** (`cors.json`) — cho phép `PUT` từ origin của trang. Sửa `AllowedOrigins`
cho đúng domain thật của bạn:

```json
[
  {
    "AllowedOrigins": ["https://stage-preview.felic.studio", "http://localhost:8787"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type"],
    "MaxAgeSeconds": 3600
  }
]
```

> Nếu thiếu CORS, việc xuất bản sẽ báo lỗi "Direct upload to storage was blocked…".

### Chạy thử local

```bash
# .dev.vars (đã gitignore) chứa secrets cho local:
#   ADMIN_USER=admin
#   ADMIN_PASSWORD_HASH=<output của hash-password.mjs>
#   SESSION_SECRET=local-dev-secret
#   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME
wrangler dev
```

> Migrate từ GitHub Pages: domain `stage-preview.felic.studio` được cấu hình lại trong dashboard Cloudflare Workers; file `CNAME` của GitHub Pages không còn cần thiết.

## 8. Phát trực tiếp lên LED (Live / WebRTC)

Mỗi nhóm LED có thể nhận một **nguồn video trực tiếp** thay cho file tĩnh. Bấm nút
**Mapled** (hoặc *Import Image / Video* ở tab 2D) → menu hiện các lựa chọn:

- **Tệp cục bộ** – như trước.
- **Camera / thiết bị thu (NDI)** – `getUserMedia`. Trình duyệt không đọc NDI trực
  tiếp; hãy dùng **NDI Tools → Virtual Input** (hoặc OBS bật *Virtual Camera* với
  nguồn NDI) để biến composition After Effects/NDI thành một "webcam ảo", rồi chọn
  thiết bị đó ở đây.
- **WebRTC / WHEP (MediaMTX)** – độ trễ thấp (< 1s) cho phát trực tiếp.

### Phát qua MediaMTX (WHEP)

[MediaMTX](https://github.com/bluenviron/mediamtx) là media server tự host hỗ trợ
WebRTC/WHEP. Quy trình:

1. Đẩy nguồn vào MediaMTX (ví dụ OBS hoặc ffmpeg lấy NDI → RTMP/RTSP/SRT tới
   MediaMTX, hoặc WHIP từ trình duyệt).
2. URL đọc WHEP có dạng `http://<host>:8889/<đường-dẫn>/whep`. Dán vào lựa chọn
   **WebRTC / WHEP** (URL `webrtc://…` hoặc kết thúc bằng `/whep` cũng được tự nhận).
3. Để người khác xem qua **link chia sẻ**: **Lưu nâng cao** dự án (mục 7). Dự án
   ghi nhớ URL luồng (không nhúng byte), nên mở `/<slug>` ở máy khác sẽ **tự kết
   nối lại** luồng và chiếu trực tiếp lên LED.

> **CORS/mạng**: máy người xem phải truy cập được MediaMTX. Bật CORS cho endpoint
> WHEP (`webrtcAllowOrigin` / header `Access-Control-Allow-Origin`) và để server
> công khai (hoặc cùng mạng). Một feed live không lưu được dạng file — nếu lưu
> "kèm asset" thì nhóm dùng camera sẽ rỗng khi mở lại; chỉ WHEP mới tự kết nối lại.

### Chế độ xem (link chia sẻ)

Khi mở một dự án đã xuất bản qua `/<slug>`, trang vào **chế độ xem chỉ-đọc**: ẩn
toàn bộ panel/thanh công cụ chỉnh sửa, khóa thao tác chọn LED trong 3D, và chiếu
luồng WHEP trực tiếp lên các tấm LED (chỉ xoay/zoom được). Chủ dự án muốn mở để
chỉnh sửa thì thêm `?edit=1` vào link (ví dụ `/<slug>?edit=1`).
