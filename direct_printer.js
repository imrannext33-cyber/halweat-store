// Direct thermal printer bridge: Web Bluetooth (BLE) and WebUSB.
// Works in Chrome / Edge on Android and desktop. Safari (iPhone) exposes
// neither API, so the app falls back to the system print dialog there.
(function () {
  'use strict';

  // GATT services used by common BLE thermal / label printers. Web Bluetooth
  // only lets a page use services listed here.
  var PRINTER_SERVICES = [
    '000018f0-0000-1000-8000-00805f9b34fb', // most Chinese ESC/POS & label printers
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Xprinter / Gprinter / HPRT
    '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC/Microchip transparent UART
    '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART
    '0000ff00-0000-1000-8000-00805f9b34fb',
    '0000fff0-0000-1000-8000-00805f9b34fb',
    '0000ffe0-0000-1000-8000-00805f9b34fb',
    '0000ae30-0000-1000-8000-00805f9b34fb',
    '0000af30-0000-1000-8000-00805f9b34fb',
    '0000ff12-0000-1000-8000-00805f9b34fb',
    '0000fee7-0000-1000-8000-00805f9b34fb',
    '0000fea0-0000-1000-8000-00805f9b34fb',
  ];

  var state = {
    kind: '',          // 'bluetooth' | 'usb'
    btDevice: null,
    btChar: null,
    usbDevice: null,
    usbEndpoint: 0,
  };

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function support() {
    var nav = window.navigator;
    return {
      bluetooth: !!(nav.bluetooth && nav.bluetooth.requestDevice),
      usb: !!(nav.usb && nav.usb.requestDevice),
    };
  }

  function info() {
    if (state.kind === 'bluetooth' && state.btDevice) {
      return {
        kind: 'bluetooth',
        id: state.btDevice.id,
        name: state.btDevice.name || 'طابعة بلوتوث',
        connected: !!(state.btDevice.gatt && state.btDevice.gatt.connected && state.btChar),
      };
    }
    if (state.kind === 'usb' && state.usbDevice) {
      var d = state.usbDevice;
      return {
        kind: 'usb',
        id: d.vendorId + ':' + d.productId + ':' + (d.serialNumber || ''),
        name: d.productName || d.manufacturerName || 'طابعة USB',
        connected: !!d.opened,
      };
    }
    return null;
  }

  // ---------------- Bluetooth ----------------

  async function findWritableCharacteristic(server) {
    var services = [];
    try {
      services = await server.getPrimaryServices();
    } catch (e) {
      throw new Error('الطابعة لا تعرض خدمة طباعة معروفة عبر البلوتوث');
    }
    var fallback = null;
    for (var i = 0; i < services.length; i++) {
      var chars = [];
      try { chars = await services[i].getCharacteristics(); } catch (_) { continue; }
      for (var j = 0; j < chars.length; j++) {
        var p = chars[j].properties;
        if (p.writeWithoutResponse) return chars[j];
        if (p.write && !fallback) fallback = chars[j];
      }
    }
    if (fallback) return fallback;
    throw new Error('لم يتم العثور على قناة كتابة في الطابعة');
  }

  async function connectBluetooth(device) {
    var server = await device.gatt.connect();
    var ch = await findWritableCharacteristic(server);
    state.kind = 'bluetooth';
    state.btDevice = device;
    state.btChar = ch;
    state.usbDevice = null;
    device.addEventListener('gattserverdisconnected', function () {
      state.btChar = null;
    });
    return info();
  }

  async function searchBluetooth() {
    if (!support().bluetooth) {
      throw new Error('هذا المتصفح لا يدعم البلوتوث. استخدم Chrome على أندرويد');
    }
    var device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: PRINTER_SERVICES,
    });
    return connectBluetooth(device);
  }

  async function reconnectBluetooth(id) {
    if (state.btDevice && state.btDevice.id === id) {
      if (state.btDevice.gatt.connected && state.btChar) return info();
      return connectBluetooth(state.btDevice);
    }
    if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return null;
    var devices = await navigator.bluetooth.getDevices();
    for (var i = 0; i < devices.length; i++) {
      if (devices[i].id === id) return connectBluetooth(devices[i]);
    }
    return null;
  }

  async function writeBluetooth(data, chunkSize) {
    var ch = state.btChar;
    if (!ch) throw new Error('الطابعة غير متصلة');
    var size = chunkSize || 180;
    var noResp = ch.properties.writeWithoutResponse;
    for (var off = 0; off < data.length; off += size) {
      var part = data.slice(off, off + size);
      if (noResp && ch.writeValueWithoutResponse) {
        await ch.writeValueWithoutResponse(part);
        // Give slow printers time to drain their buffer.
        if ((off / size) % 8 === 7) await sleep(20);
      } else if (ch.writeValueWithResponse) {
        await ch.writeValueWithResponse(part);
      } else {
        await ch.writeValue(part);
      }
    }
  }

  // ---------------- USB ----------------

  async function openUsb(device) {
    if (!device.opened) await device.open();
    if (device.configuration === null) await device.selectConfiguration(1);
    var cfg = device.configuration;
    for (var i = 0; i < cfg.interfaces.length; i++) {
      var iface = cfg.interfaces[i];
      var alts = iface.alternates || [iface.alternate];
      for (var a = 0; a < alts.length; a++) {
        var eps = alts[a].endpoints || [];
        for (var e = 0; e < eps.length; e++) {
          if (eps[e].direction === 'out' && eps[e].type === 'bulk') {
            if (!iface.claimed) await device.claimInterface(iface.interfaceNumber);
            if (alts.length > 1) {
              await device.selectAlternateInterface(iface.interfaceNumber, alts[a].alternateSetting);
            }
            state.kind = 'usb';
            state.usbDevice = device;
            state.usbEndpoint = eps[e].endpointNumber;
            state.btDevice = null;
            state.btChar = null;
            return info();
          }
        }
      }
    }
    throw new Error('هذا الجهاز لا يبدو طابعة (لا توجد قناة إرسال)');
  }

  async function searchUsb() {
    if (!support().usb) {
      throw new Error('هذا المتصفح لا يدعم USB. استخدم Chrome على أندرويد أو الكمبيوتر');
    }
    var device = await navigator.usb.requestDevice({ filters: [] });
    return openUsb(device);
  }

  async function reconnectUsb(id) {
    if (!navigator.usb || !navigator.usb.getDevices) return null;
    var devices = await navigator.usb.getDevices();
    for (var i = 0; i < devices.length; i++) {
      var d = devices[i];
      if (d.vendorId + ':' + d.productId + ':' + (d.serialNumber || '') === id) {
        return openUsb(d);
      }
    }
    return null;
  }

  async function writeUsb(data) {
    var d = state.usbDevice;
    if (!d || !d.opened) throw new Error('الطابعة غير متصلة');
    var size = 16384;
    for (var off = 0; off < data.length; off += size) {
      await d.transferOut(state.usbEndpoint, data.slice(off, off + size));
    }
  }

  // ---------------- Public API ----------------

  window.halweatPrinter = {
    support: support,
    info: info,
    searchBluetooth: searchBluetooth,
    searchUsb: searchUsb,
    reconnect: async function (kind, id) {
      try {
        if (kind === 'bluetooth') return await reconnectBluetooth(id);
        if (kind === 'usb') return await reconnectUsb(id);
      } catch (_) {}
      return null;
    },
    write: async function (data, chunkSize) {
      if (state.kind === 'bluetooth') return writeBluetooth(data, chunkSize);
      if (state.kind === 'usb') return writeUsb(data);
      throw new Error('لا توجد طابعة مقترنة');
    },
    disconnect: async function () {
      try {
        if (state.btDevice && state.btDevice.gatt.connected) state.btDevice.gatt.disconnect();
        if (state.usbDevice && state.usbDevice.opened) await state.usbDevice.close();
      } catch (_) {}
      if (state.btDevice && state.btDevice.forget) {
        try { await state.btDevice.forget(); } catch (_) {}
      }
      if (state.usbDevice && state.usbDevice.forget) {
        try { await state.usbDevice.forget(); } catch (_) {}
      }
      state.kind = '';
      state.btDevice = null;
      state.btChar = null;
      state.usbDevice = null;
    },
  };
})();
