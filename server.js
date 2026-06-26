#!/usr/bin/env node

/**
 * Zebra Print Server
 * Drop-in replacement for Zebra Browser Print.
 * Exposes the same HTTP API on port 9101.
 *
 * Uses the WebUSB backend from the `usb` package, which works correctly
 * with WinUSB/libwdi drivers on Windows.
 *
 * Endpoints:
 *   GET  /available        -> list connected Zebra USB printers
 *   GET  /default          -> first available printer
 *   POST /write            -> send ZPL  { device: { uid }, data: "<ZPL>" }
 *   GET  /read             -> read back  ?uid=<uid>&length=<n>
 *   GET  /ping             -> health check
 *   GET  /debug/usb        -> dump all USB devices (troubleshooting)
 */

const express        = require('express');
const cors           = require('cors');
const { WebUSB }     = require('usb');
const app            = express();

const PORT            = 9101;
const ZEBRA_VENDOR_ID = 0x0A5F;

// WebUSB instance — allowAllDevices lets us enumerate without pre-filtering
const webusb = new WebUSB({ allowAllDevices: true });

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ── USB helpers ───────────────────────────────────────────────────────────────

async function getZebraDevices() {
  const all = await webusb.getDevices();
  return all.filter(d => d.vendorId === ZEBRA_VENDOR_ID);
}

function deviceUid(device) {
  return `${device.vendorId.toString(16).padStart(4,'0')}:${device.productId.toString(16).padStart(4,'0')}:${device.serialNumber ?? 'noserial'}`;
}

function deviceInfo(device) {
  return {
    uid:          deviceUid(device),
    vendor_id:    device.vendorId,
    product_id:   device.productId,
    name:         device.productName || `Zebra ${device.productId.toString(16).toUpperCase()}`,
    manufacturer: device.manufacturerName || 'Zebra',
    serial:       device.serialNumber || null,
    connection:   'usb',
  };
}

/**
 * Open a WebUSB device, select config, claim the first interface with a
 * bulk-out endpoint, and return { device, ifaceNumber, outEndpoint, inEndpoint }.
 */
async function openDevice(device) {
  await device.open();

  if (device.configuration === null) {
    await device.selectConfiguration(1);
  }

  let ifaceNumber = null;
  let outEndpoint = null;
  let inEndpoint  = null;

  outer:
  for (const iface of device.configuration.interfaces) {
    for (const alt of iface.alternates) {
      let foundOut = null;
      let foundIn  = null;

      for (const ep of alt.endpoints) {
        if (ep.direction === 'out' && ep.type === 'bulk') foundOut = ep;
        if (ep.direction === 'in'  && ep.type === 'bulk') foundIn  = ep;
      }

      if (foundOut) {
        ifaceNumber = iface.interfaceNumber;
        outEndpoint = foundOut;
        inEndpoint  = foundIn;
        await device.claimInterface(ifaceNumber);
        break outer;
      }
    }
  }

  if (outEndpoint === null) {
    await device.close();
    throw new Error('No bulk-out endpoint found on device');
  }

  return { device, ifaceNumber, outEndpoint, inEndpoint };
}

async function closeDevice({ device, ifaceNumber }) {
  try { await device.releaseInterface(ifaceNumber); } catch (_) {}
  try { await device.close(); }                       catch (_) {}
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/available', async (_req, res) => {
  try {
    const devices  = await getZebraDevices();
    const printers = devices.map(deviceInfo);
    console.log(`  Found ${printers.length} Zebra device(s)`);
    res.json({ printer: printers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/default', async (_req, res) => {
  try {
    const devices = await getZebraDevices();
    if (devices.length === 0) return res.status(404).json({ error: 'No Zebra printers found' });
    res.json(deviceInfo(devices[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/write', async (req, res) => {
  const { device: deviceRef, data: zpl } = req.body;

  if (!deviceRef?.uid) return res.status(400).json({ error: 'Missing device.uid' });
  if (!zpl)            return res.status(400).json({ error: 'Missing data (ZPL)' });

  const devices = await getZebraDevices();
  const target  = devices.find(d => deviceUid(d) === deviceRef.uid);
  if (!target) return res.status(404).json({ error: `Printer not found: ${deviceRef.uid}` });

  let handle;
  try {
    handle = await openDevice(target);
    const buf = Buffer.from(zpl, 'utf8');
    await handle.device.transferOut(handle.outEndpoint.endpointNumber, buf);
    console.log(`  Wrote ${buf.length} bytes to ${deviceRef.uid}`);
    res.json({ success: true });
  } catch (err) {
    console.error('  Write error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    if (handle) await closeDevice(handle);
  }
});

app.get('/read', async (req, res) => {
  const uid    = req.query.uid;
  const length = parseInt(req.query.length, 10) || 256;

  if (!uid) return res.status(400).json({ error: 'Missing uid query parameter' });

  const devices = await getZebraDevices();
  const target  = devices.find(d => deviceUid(d) === uid);
  if (!target) return res.status(404).json({ error: `Printer not found: ${uid}` });

  let handle;
  try {
    handle = await openDevice(target);
    if (!handle.inEndpoint) return res.status(500).json({ error: 'No bulk-in endpoint on device' });

    const result = await handle.device.transferIn(handle.inEndpoint.endpointNumber, length);
    const text   = Buffer.from(result.data.buffer).toString('utf8');
    console.log(`  Read ${result.data.byteLength} bytes from ${uid}`);
    res.json({ data: text });
  } catch (err) {
    console.error('  Read error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    if (handle) await closeDevice(handle);
  }
});

// ── Health check ──────────────────────────────────────────────────────────────

app.get('/ping', (_req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

// ── Debug ─────────────────────────────────────────────────────────────────────

app.get('/debug/usb', async (_req, res) => {
  try {
    const all     = await webusb.getDevices();
    const devices = all.map(d => ({
      vendor_hex:   '0x' + d.vendorId.toString(16).padStart(4,'0'),
      product_hex:  '0x' + d.productId.toString(16).padStart(4,'0'),
      vendor_id:    d.vendorId,
      product_id:   d.productId,
      name:         d.productName     || null,
      manufacturer: d.manufacturerName || null,
      serial:       d.serialNumber    || null,
    }));
    res.json({ total: devices.length, devices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Zebra Print Server running on http://127.0.0.1:${PORT}`);
  console.log(`  GET  /available  — list USB Zebra printers`);
  console.log(`  GET  /default    — first available printer`);
  console.log(`  POST /write      — send ZPL  { device: { uid }, data: "<ZPL>" }`);
  console.log(`  GET  /read       — read back  ?uid=<uid>&length=<n>`);
  console.log(`  GET  /ping       — health check`);
  console.log(`  GET  /debug/usb  — dump all USB devices`);
});
