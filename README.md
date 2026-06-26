# Zebra Print Server

Drop-in replacement for Zebra Browser Print. Runs a local HTTP server on
`127.0.0.1:9101` and exposes the same API surface, so existing web apps need
minimal or no changes.

---

## Requirements

- Node.js 18+
- A connected Zebra USB printer
- **Linux**: `libusb-1.0` (`sudo apt install libusb-1.0-0-dev`)
- **macOS**: `libusb` via Homebrew (`brew install libusb`)
- **Windows**: Install the WinUSB driver for your Zebra printer using
  [Zadig](https://zadig.akeo.ie/) (replace the Zebra driver with WinUSB)

> On Linux you may also need a udev rule so the server can access the USB
> device without root:
> ```
> echo 'SUBSYSTEM=="usb", ATTRS{idVendor}=="0a5f", MODE="0666"' \
>   | sudo tee /etc/udev/rules.d/99-zebra.rules
> sudo udevadm control --reload-rules && sudo udevadm trigger
> ```

---

## Install & run

```bash
npm install
npm start
```

---

## API

All responses are JSON. The server only binds to `127.0.0.1` (localhost).

### `GET /available`
Returns all connected Zebra USB printers.

```json
{
  "printer": [
    {
      "uid": "0a5f:0223:1:3",
      "vendor_id": 2655,
      "product_id": 547,
      "name": "Zebra 0223",
      "connection": "usb"
    }
  ]
}
```

### `GET /default`
Returns the first connected printer. `404` if none found.

### `POST /write`
Send ZPL to a printer.

**Body:**
```json
{
  "device": { "uid": "0a5f:0223:1:3" },
  "data": "^XA^FO50,50^ADN,36,20^FDHello World^FS^XZ"
}
```

**Response:**
```json
{ "success": true }
```

### `GET /read?uid=<uid>&length=<n>`
Read up to `length` bytes back from the printer (useful for `~HS` host
status queries). Defaults to 256 bytes.

```json
{ "data": "\u0000\u0000..." }
```

### `GET /ping`
Health check.

---

## Calling from your web app

If you were previously using the Zebra Browser Print JS SDK, the calls map
directly. Here's a minimal vanilla example:

```js
// List printers
const { printer } = await fetch('http://localhost:9101/available').then(r => r.json());
const uid = printer[0]?.uid;

// Print ZPL
await fetch('http://localhost:9101/write', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    device: { uid },
    data: '^XA^FO50,50^ADN,36,20^FDTest^FS^XZ'
  })
});
```

---

## Running as a service (Linux systemd)

Create `/etc/systemd/system/zebra-print.service`:

```ini
[Unit]
Description=Zebra Print Server
After=network.target

[Service]
ExecStart=/usr/bin/node /path/to/zebra-print-server/server.js
Restart=always
User=youruser
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now zebra-print
```
