'use strict';
const LightProtocol = (() => {
  function crc32(bytes) {
    let c = 0xffffffff;
    for (const b of bytes) {
      c ^= b;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
    }
    return (~c) >>> 0;
  }
  function packet(category, command, data = 'x') {
    const enc = new TextEncoder();
    const prefix = '\x02:' + category + ':' + command + ':' + data + ':      88:';
    const crc = crc32(enc.encode(prefix)).toString(16).padStart(8, ' ');
    const frame = enc.encode(prefix + crc + ':\x03');
    if (frame.length > 64) throw new Error('Packet too long');
    const out = new Uint8Array(64);
    out.set(frame);
    return out;
  }
  function parse(bytes) {
    const start = bytes.indexOf(2), end = bytes.indexOf(3);
    if (start < 0 || end <= start) return null;
    const fields = new TextDecoder('gbk').decode(bytes.slice(start + 1, end)).split(':');
    if (fields.length < 6 || fields[0] !== '') return null;
    return { category: fields[1], command: fields[2], data: fields[3] };
  }
  function imu(bytes) {
    if (bytes.length < 100 || bytes[0] !== 1) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const gm = v.getUint32(52, true), gd = v.getUint32(56, true);
    const am = v.getUint32(80, true), ad = v.getUint32(84, true);
    if (!gd || !ad) return null;
    return {
      gyro: [60, 64, 68].map(i => v.getInt32(i, true) * gm / gd),
      accel: [88, 92, 96].map(i => v.getInt32(i, true) * am / ad * 9.81)
    };
  }
  function withReportId(id, payload) {
    const bytes = new Uint8Array(payload.length + 1);
    bytes[0] = id; bytes.set(payload, 1);
    return bytes;
  }
  function ovOutput(size, command, value) {
    if (size < 2) throw new Error('OV580 output report is too short');
    const bytes = new Uint8Array(size);
    bytes.set([command, value]);
    return bytes;
  }
  return { crc32, packet, parse, imu, withReportId, ovOutput };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = LightProtocol;

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let mcu = null, ov = null, pending = null, ovPending = null, busy = false;
  let streaming = false, sampleCount = 0, rateCount = 0;
  let mcuSerial = null, serialReader = null, serialTask = null, serialClosing = false;
  let sdkSent = false, heartbeatTimer = null;
  const enabledReports = new Set();
  let lastRate = performance.now(), lastPaint = 0, cameraStream = null, audio = null;
  let writeQueue = Promise.resolve(), vsyncCount = 0;
  const profiles = {
    ov: { vendorId:0x05a9, productId:0x0680, outputId:2, name:'USB Camera-OV580' },
    cypress: { vendorId:0x04b4, productId:0x3120, name:'Cypress Control Interface' },
    stm: { vendorId:0x0483, productId:0x5740, name:'STM32 serial MCU' },
    light: { vendorId:0x0486, productId:0x573c, name:'Nreal Light HID MCU' }
  };
  const matchesProfile = (device, profile) =>
    device.vendorId === profile.vendorId && device.productId === profile.productId;
  async function chooseHid(filters) {
    return (await navigator.hid.requestDevice({ filters }))[0];
  }
  const barNames = ['G X','G Y','G Z','A X','A Y','A Z'];
  for (const name of barNames) {
    const row = document.createElement('div');
    row.className = 'bars';
    row.innerHTML = '<span>' + name + '</span><meter min="-1" max="1" value="0"></meter><span>—</span>';
    $('bars').appendChild(row);
  }
  function log(message) {
    const el = $('log');
    el.textContent = (el.textContent + '[' + new Date().toLocaleTimeString() + '] ' + message + '\n').slice(-24000);
    el.scrollTop = el.scrollHeight;
  }
  function status(id, label, style = '') {
    $(id).textContent = label;
    $(id).className = 'status ' + style;
  }
  function mcuConnected() { return !!(mcu?.opened || mcuSerial); }
  function cypressSelected() { return !!mcu && matchesProfile(mcu, profiles.cypress); }
  function refresh() {
    const connected = mcuConnected(), usable = connected && !cypressSelected();
    $('connectMcuSerial').disabled = !navigator.serial || connected || busy;
    $('connectMcuHid').disabled = !navigator.hid || connected || busy;
    $('closeMcu').disabled = !connected || busy;
    $('queries').disabled = !usable || busy;
    for (const id of ['setMode','setBright','sdkInit','heartbeat','ambientToggle','vsyncToggle','magToggle','rgbToggle','stereoToggle']) {
      $(id).disabled = !usable || busy;
    }
    $('heartbeat').textContent = heartbeatTimer ? 'Stop heartbeat' : 'Start heartbeat';
    for (const [id, key, label] of reportControls) {
      $(id).textContent = (enabledReports.has(key) ? 'Disable ' : 'Enable ') + label;
      $(id).setAttribute('aria-pressed', String(enabledReports.has(key)));
    }
    $('connectImu').disabled = !navigator.hid || !!ov;
    $('closeImu').disabled = !ov || busy;
    $('stream').disabled = !ov || busy;
    $('calibration').disabled = !ov || busy || streaming;
  }
  function outputSize(device, id) {
    const reports = [];
    function visit(c) {
      for (const r of c.outputReports || []) if (r.reportId === id) reports.push(r);
      for (const child of c.children || []) visit(child);
    }
    for (const c of device.collections) visit(c);
    const sizes = reports.map(r => Math.ceil(r.items.reduce((n, i) => n + i.reportSize * i.reportCount, 0) / 8));
    return sizes.length ? Math.max(...sizes) : 0;
  }
  const reportControls = [
    ['ambientToggle','L','ambient'], ['vsyncToggle','N','V-sync'],
    ['magToggle','U','magnetometer'], ['rgbToggle','h','RGB camera'],
    ['stereoToggle','i','stereo cameras']
  ];
  async function sendMcu(category, command, data = 'x') {
    if (cypressSelected()) throw new Error('Cypress MCU protocol is unverified');
    const hid = mcu, serial = mcuSerial;
    if (!hid?.opened && !serial?.writable) throw new Error('MCU disconnected');
    const packet = LightProtocol.packet(category, command, data);
    const task = writeQueue.catch(() => {}).then(async () => {
      if (hid?.opened) return hid.sendReport(0, packet);
      if (!serial?.writable) throw new Error('Serial MCU disconnected');
      const writer = serial.writable.getWriter();
      try { await writer.write(packet); } finally { writer.releaseLock(); }
    });
    writeQueue = task;
    return task;
  }
  function request(category, command, data = 'x') {
    if (pending) return Promise.reject(new Error('Another query is pending'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = null; reject(new Error('No response for ' + category + ':' + command));
      }, 2000);
      pending = { category: String.fromCharCode(category.charCodeAt(0) + 1), command, resolve, reject, timer };
      sendMcu(category, command, data).catch(error => {
        if (pending && pending.timer === timer) {
          clearTimeout(timer); pending = null; reject(error);
        }
      });
    });
  }
  function onMcu(event) {
    const bytes = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
    handleMcuBytes(bytes);
  }
  function handleMcuBytes(bytes) {
    const p = LightProtocol.parse(bytes);
    if (!p) return;
    const control = reportControls.find(([,cmd]) => cmd === p.command);
    if (control) {
      const message = control[2] + ' reply · type ' + p.category + ' · data ' + p.data;
      $('controlFeedback').textContent = message;
      log(message);
    }
    if (pending && p.category === pending.category && p.command === pending.command) {
      const q = pending; pending = null; clearTimeout(q.timer); q.resolve(p.data); return;
    }
    if ((p.command === 'K' || p.command === '13') && ['UP','DN'].includes(p.data)) {
      $('key').textContent = p.data + ' · ' + new Date().toLocaleTimeString();
      status('eventStatus', 'Button received', 'ok');
      log('Button ' + p.data);
    } else if (['near','away','aloof'].includes(p.data)) {
      $('prox').textContent = p.data === 'near' ? 'Near' : 'Far (' + p.data + ')';
      status('eventStatus', 'Sensor received', 'ok');
    } else if (p.command === 'L') {
      $('ambient').textContent = p.data;
    } else if (p.command === 'S') {
      vsyncCount++;
      if (vsyncCount % 30 === 0) $('vsync').textContent = String(vsyncCount);
    }
  }
  async function openDevice(kind) {
    const filters = kind === 'mcu'
      ? [{vendorId:0x04b4,productId:0x3120},{vendorId:0x0486,productId:0x573c},{vendorId:0x0486,productId:0x5740},
         {vendorId:0x0483,productId:0x5740},{vendorId:0x3318,productId:0x573c},{vendorId:0x3318,productId:0x5740}]
      : [{vendorId:0x05a9,productId:0x0680}];
    const device = await chooseHid(filters);
    if (!device) return;
    const reportId = kind === 'ov' ? profiles.ov.outputId : 0;
    const size = outputSize(device, reportId);
    const cypressSelected = kind === 'mcu' && matchesProfile(device, profiles.cypress);
    if (kind === 'mcu' && !cypressSelected && size < 64) throw new Error('MCU requires a 64-byte output report with ID 0.');
    if (kind === 'ov' && size < 2) throw new Error('OV580 report ID 2 is unavailable. Check the selected interface.');
    await device.open();
    if (kind === 'mcu') {
      mcu = device; device.addEventListener('inputreport', onMcu);
      status('mcuStatus', cypressSelected ? 'Cypress HID connected · inspection only' : 'Connected','ok');
      if (cypressSelected) log('Cypress 04b4:3120 opened. MCU protocol unverified; commands disabled.');
    } else {
      ov = device; device.addEventListener('inputreport', onImu);
      status('imuStatus','Connected','ok');
    }
    log('Opened ' + kind + ' ' + (device.productName || 'HID device') + ' (output ' + size + ' bytes).');
    refresh();
  }
  function stopHeartbeat() {
    clearInterval(heartbeatTimer); heartbeatTimer = null;
  }
  async function startHeartbeat() {
    if (heartbeatTimer) return;
    if (!sdkSent) {
      await sendMcu('@','3','1'); sdkSent = true;
    }
    await sendMcu('@','K','x');
    heartbeatTimer = setInterval(() => {
      sendMcu('@','K','x').catch(e => {
        stopHeartbeat(); log('Heartbeat stopped: ' + e.message); refresh();
      });
    }, 250);
    log('SDK heartbeat started.');
  }
  function resetMcuState(label = 'Disconnected') {
    stopHeartbeat(); sdkSent = false; enabledReports.clear();
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error(label)); pending = null; }
    status('mcuStatus',label,label === 'Unplugged' ? 'bad' : '');
    status('eventStatus','Waiting');
    $('mcuTransport').textContent = 'No transport connected.';
    for (const id of ['fw','sn','mode','bright','key','prox','ambient','vsync']) $(id).textContent = '—';
    delete $('mode').dataset.raw; delete $('bright').dataset.raw;
  }
  async function closeMcu() {
    if (!mcuConnected()) return;
    for (const cmd of enabledReports) {
      try { await sendMcu('1',cmd,'0'); } catch (e) { log('Disable ' + cmd + ': ' + e.message); }
    }
    stopHeartbeat();
    const hid = mcu, serial = mcuSerial;
    serialClosing = true;
    try {
      await writeQueue.catch(() => {});
      if (hid) {
        hid.removeEventListener('inputreport',onMcu);
        if (hid.opened) await hid.close();
      }
      if (serial) {
        if (serialReader) { try { await serialReader.cancel(); } catch (_) {} }
        if (serialTask) await serialTask;
        await serial.close();
      }
    } finally {
      mcu = null; mcuSerial = null; serialReader = null; serialTask = null;
      serialClosing = false; resetMcuState(); refresh(); log('MCU closed.');
    }
  }
  async function readValues() {
    for (const [id,cmd] of [['fw','5'],['sn','C'],['mode','3'],['bright','1']]) {
      try {
        const value = await request('3',cmd,'x');
        if (!value) throw new Error('Empty response');
        $(id).textContent = value;
        if (id === 'mode' || id === 'bright') $(id).dataset.raw = value[0];
        if (id === 'mode' && ['1','3','4'].includes(value[0])) $('modeInput').value = value[0];
        if (id === 'bright' && /^[0-7]$/.test(value[0])) $('brightInput').value = value[0];
      } catch (e) {
        $(id).textContent = 'No response';
        if (id === 'mode' || id === 'bright') delete $(id).dataset.raw;
        log(id + ': ' + e.message);
      }
    }
  }
  async function connectSerial() {
    const port = await navigator.serial.requestPort({filters:[{usbVendorId:0x0483,usbProductId:0x5740}]});
    await port.open({baudRate:115200,flowControl:'none'});
    mcuSerial = port;
    status('mcuStatus','Connected','ok');
    $('mcuTransport').textContent = 'Web Serial · 115200 baud';
    serialClosing = false;
    serialTask = (async () => {
      let frame = [];
      try {
        const reader = port.readable.getReader(); serialReader = reader;
        try {
          while (true) {
            const {value,done} = await reader.read();
            if (done) break;
            if (value?.length && $('logSerialRaw').checked) {
              const hex = Array.from(value, b => b.toString(16).padStart(2,'0')).join(' ');
              const ascii = Array.from(value, b => b >= 32 && b <= 126 ? String.fromCharCode(b) : '.').join('');
              log('Serial RX [' + hex + '] ' + ascii);
            }
            for (const byte of value || []) {
              if (byte === 2) frame = [];
              if (byte === 2 || frame.length) frame.push(byte);
              if (byte === 3 && frame.length) { handleMcuBytes(Uint8Array.from(frame)); frame = []; }
              if (frame.length > 4096) frame = [];
            }
          }
        } finally { reader.releaseLock(); serialReader = null; }
      } catch (e) { if (!serialClosing) log('Serial read: ' + e.message); }
      finally {
        if (!serialClosing && mcuSerial === port) {
          mcuSerial = null; resetMcuState('Unplugged'); refresh();
          try { await port.close(); } catch (_) {}
        }
      }
    })();
    log('MCU connected via serial.');
  }
  async function ovCommand(enabled) {
    if (!ov) throw new Error('OV580 disconnected');
    const size = outputSize(ov, profiles.ov.outputId);
    const bytes = LightProtocol.ovOutput(size, 0x19, enabled ? 1 : 0);
    await ov.sendReport(profiles.ov.outputId, bytes);
  }
  function onImu(event) {
    const payload = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
    const bytes = LightProtocol.withReportId(event.reportId, payload);
    if (bytes[0] === 2 && ovPending) {
      const q = ovPending; ovPending = null; clearTimeout(q.timer); q.resolve(bytes.slice()); return;
    }
    if (!streaming) return;
    const sample = LightProtocol.imu(bytes);
    if (!sample) return;
    sampleCount++; rateCount++;
    const now = performance.now();
    if (now - lastRate >= 1000) {
      $('rate').textContent = (rateCount * 1000 / (now - lastRate)).toFixed(1);
      $('samples').textContent = String(sampleCount);
      rateCount = 0; lastRate = now;
      status('imuStatus','Receiving','ok');
    }
    if (now - lastPaint < 75) return;
    lastPaint = now;
    const values = [...sample.gyro, ...sample.accel];
    Array.from($('bars').children).forEach((row, i) => {
      const scale = i < 3 ? 180 : 20;
      const meter = row.querySelector('meter');
      meter.min = -scale; meter.max = scale; meter.value = values[i];
      row.lastElementChild.textContent = values[i].toFixed(1);
      row.title = i < 3 ? 'Degrees per second' : 'Meters per second squared';
    });
  }
  async function closeImu() {
    if (!ov) return;
    if (streaming) {
      try { await ovCommand(false); } catch (e) { log(e.message); }
    }
    streaming = false;
    const d = ov; ov = null;
    d.removeEventListener('inputreport', onImu);
    if (d.opened) await d.close();
    $('stream').textContent = 'Start IMU';
    status('imuStatus','Disconnected'); refresh(); log('OV580 closed.');
  }
  function ovReadCommand(command) {
    if (!ov || ovPending) return Promise.reject(new Error('OV580 unavailable or busy'));
    const device = ov;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ovPending = null; reject(new Error('OV580 command timed out'));
      }, 2000);
      ovPending = { resolve, reject, timer };
      const bytes = LightProtocol.ovOutput(outputSize(device, profiles.ov.outputId), command, 0);
      device.sendReport(profiles.ov.outputId, bytes).catch(e => {
        if (ovPending && ovPending.timer === timer) {
          clearTimeout(timer); ovPending = null; reject(e);
        }
      });
    });
  }
  function bind(id, fn) {
    $(id).onclick = async () => {
      try { await fn(); } catch (e) { log(id + ': ' + e.message); }
      refresh();
    };
  }
  async function exclusive(fn) {
    if (busy) return;
    busy = true; refresh();
    try { await fn(); } finally { busy = false; refresh(); }
  }
  bind('connectMcuSerial', () => exclusive(async () => {
    await connectSerial(); await readValues();
  }));
  bind('connectMcuHid', () => exclusive(async () => {
    await openDevice('mcu');
    if (mcu && !cypressSelected()) {
      $('mcuTransport').textContent = 'WebHID · ' + (mcu.productName || 'MCU');
      await readValues();
    } else if (cypressSelected()) $('mcuTransport').textContent = 'Cypress HID · inspection only';
  }));
  bind('closeMcu', () => exclusive(closeMcu));
  bind('connectImu', () => openDevice('ov'));
  bind('closeImu', closeImu);
  bind('queries', () => exclusive(readValues));
  bind('setMode', () => exclusive(async () => {
    const value = $('modeInput').value;
    if (!['1','3','4'].includes(value)) throw new Error('Invalid display mode');
    if (value !== '1') await startHeartbeat();
    const reply = await request('1','3',value);
    log('Set display mode response: ' + reply);
    const current = await request('3','3','x');
    $('mode').textContent = current; $('mode').dataset.raw = current[0];
  }));
  bind('setBright', () => exclusive(async () => {
    const value = $('brightInput').value;
    if (!/^[0-7]$/.test(value)) throw new Error('Invalid brightness');
    const reply = await request('1','1',value);
    log('Set brightness response: ' + reply);
    const current = await request('3','1','x');
    $('bright').textContent = current; $('bright').dataset.raw = current[0];
  }));
  bind('sdkInit', () => exclusive(async () => {
    if (sdkSent) { log('SDK works already sent.'); return; }
    await sendMcu('@','3','1'); sdkSent = true; log('SDK works sent.');
  }));
  bind('heartbeat', () => exclusive(async () => {
    if (heartbeatTimer) { stopHeartbeat(); log('Heartbeat stopped. 3D display may switch off.'); }
    else await startHeartbeat();
  }));
  for (const [id,cmd,label] of reportControls) {
    bind(id, () => exclusive(async () => {
      const enable = !enabledReports.has(cmd);
      $('controlFeedback').textContent = label + (enable ? ' enable' : ' disable') + ' requested. Waiting for device reply.';
      await sendMcu('1',cmd,enable ? '1' : '0');
      if (enable) enabledReports.add(cmd); else enabledReports.delete(cmd);
      log(label + (enable ? ' enable' : ' disable') + ' requested.');
    }));
  }
  bind('stream', async () => {
    if (streaming) {
      await ovCommand(false); streaming = false;
      $('stream').textContent = 'Start IMU'; status('imuStatus','Connected','ok');
      log('IMU stop requested.');
    } else {
      sampleCount = 0; rateCount = 0; lastRate = performance.now();
      $('samples').textContent = '0'; $('rate').textContent = '—';
      streaming = true;
      try { await ovCommand(true); } catch (e) { streaming = false; throw e; }
      $('stream').textContent = 'Stop IMU'; status('imuStatus','Waiting for samples','wait');
      log('IMU stream requested.');
    }
  });
  bind('calibration', () => exclusive(async () => {
    $('calStatus').textContent = 'Reading…';
    try {
      await ovReadCommand(0x14);
      const chunks = [];
      let finished = false;
      for (let i = 0; i < 256; i++) {
        const part = await ovReadCommand(0x15);
        if (part.length < 3 || part[1] !== 1) { finished = true; break; }
        if (part[2] > part.length - 3) throw new Error('Malformed calibration block');
        chunks.push(part.slice(3, 3 + part[2]));
      }
      if (!finished) throw new Error('Calibration read exceeded limit');
      const size = chunks.reduce((n, c) => n + c.length, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const text = new TextDecoder().decode(bytes);
      const start = text.indexOf('\n\n{');
      if (start < 0) throw new Error('Calibration JSON marker not found');
      const end = text.indexOf('\n\n', start + 2);
      const config = JSON.parse(text.slice(start + 2, end < 0 ? undefined : end).replace(/\0+$/, ''));
      $('calStatus').textContent = size + ' bytes · ' + (config.IMU ? 'IMU config found' : 'JSON parsed');
      log('Calibration read and JSON parsed.');
    } catch (e) {
      $('calStatus').textContent = 'Read failed'; throw e;
    }
  }));
  if (navigator.hid) navigator.hid.addEventListener('disconnect', event => {
    if (event.device === mcu) {
      mcu = null; resetMcuState('Unplugged');
    }
    if (event.device === ov) {
      ov = null; streaming = false; status('imuStatus','Unplugged','bad'); $('stream').textContent = 'Start IMU';
      if (ovPending) { clearTimeout(ovPending.timer); ovPending.reject(new Error('OV580 unplugged')); ovPending = null; }
    }
    refresh(); log('HID device disconnected.');
  });
  let displayDetails = null, patternWindow = null;
  bind('listDisplays', async () => {
    if (!window.getScreenDetails) {
      $('displayInfo').textContent = 'Screen selection unavailable in this browser. Move the browser to the glasses with Win+Shift+Left/Right, then show the pattern.';
      return;
    }
    try {
      displayDetails = await window.getScreenDetails();
      const select = $('displaySelect'); select.replaceChildren();
      displayDetails.screens.forEach((screen, i) => {
        const option = document.createElement('option'); option.value = String(i);
        option.textContent = (screen.label || 'Display ' + (i + 1)) + ' · ' + screen.width + '×' + screen.height + (screen.isPrimary ? ' · primary' : '');
        option.selected = !screen.isPrimary; select.appendChild(option);
      });
      select.hidden = false;
      $('displayInfo').textContent = 'Select the glasses display, then Show pattern. A separate window opens there. Use its fullscreen button.';
      log('Detected ' + displayDetails.screens.length + ' displays.');
    } catch (e) {
      $('displayInfo').textContent = 'Display permission unavailable. Move the browser with Win+Shift+Left/Right.';
      log('Display selection: ' + e.message);
    }
  });
  const pattern = $('pattern');
  bind('showPattern', async () => {
    const color = $('color').value;
    if (displayDetails && !$('displaySelect').hidden) {
      const screen = displayDetails.screens[Number($('displaySelect').value)];
      if (screen) {
        const features = 'popup=yes,left=' + screen.availLeft + ',top=' + screen.availTop +
          ',width=' + screen.availWidth + ',height=' + screen.availHeight;
        if (patternWindow && !patternWindow.closed) patternWindow.close();
        patternWindow = window.open('', 'nreal-display-pattern', features);
        if (!patternWindow) throw new Error('Popup blocked. Allow popups for this page.');
        const doc = patternWindow.document;
        doc.title = 'Nreal display pattern';
        doc.body.replaceChildren();
        doc.body.style.cssText = 'margin:0;height:100vh;overflow:hidden;background:' +
          (color === 'grid' ? 'repeating-conic-gradient(#fff 0% 25%, #111 0% 50%) 0 0 / 80px 80px' : color);
        const full = doc.createElement('button'); full.textContent = 'Fullscreen';
        full.style.cssText = 'position:fixed;bottom:16px;right:100px;padding:10px';
        full.onclick = () => doc.documentElement.requestFullscreen().catch(e => log('Fullscreen: ' + e.message));
        const close = doc.createElement('button'); close.textContent = 'Close';
        close.style.cssText = 'position:fixed;bottom:16px;right:16px;padding:10px';
        close.onclick = () => patternWindow.close();
        doc.body.append(full, close); patternWindow.focus();
        log('Pattern opened on selected display: ' + (screen.label || screen.width + '×' + screen.height));
        return;
      }
    }
    pattern.style.background = color === 'grid'
      ? 'repeating-conic-gradient(#fff 0% 25%, #111 0% 50%) 0 0 / 80px 80px' : color;
    pattern.style.display = 'flex';
    try { await pattern.requestFullscreen(); } catch (_) {}
  });
  async function hidePattern() {
    if (document.fullscreenElement) await document.exitFullscreen();
    pattern.style.display = 'none';
  }
  bind('hidePattern', hidePattern);
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) pattern.style.display = 'none';
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') pattern.style.display = 'none'; });
  bind('visualPass', () => { status('visualStatus','Both eyes confirmed','ok'); log('Visual check confirmed manually.'); });
  let cameraWatch = null, cameraWindow = null, popoutVideo = null;
  function syncPreviewWindow() {
    if (!cameraWindow || cameraWindow.closed || !popoutVideo) return;
    popoutVideo.srcObject = cameraStream;
    if (cameraStream) popoutVideo.play().catch(e => log('Preview window: ' + e.message));
  }
  bind('cameraPopout', () => {
    if (cameraWindow && !cameraWindow.closed) { cameraWindow.focus(); return; }
    cameraWindow = window.open('', 'nrealCameraPreview', 'popup,width=900,height=650');
    if (!cameraWindow) throw new Error('Preview window blocked. Allow pop-ups for this site.');
    const doc = cameraWindow.document;
    doc.title = 'Nreal Light · Camera preview';
    doc.body.replaceChildren();
    doc.body.style.cssText = 'margin:0;background:#10151c;color:white;font:16px system-ui;';
    const heading = doc.createElement('p'); heading.textContent = 'Nreal Light camera preview';
    heading.style.cssText = 'margin:12px;';
    popoutVideo = doc.createElement('video');
    popoutVideo.autoplay = true; popoutVideo.muted = true; popoutVideo.playsInline = true;
    popoutVideo.style.cssText = 'width:100%;max-height:85vh;object-fit:contain;';
    doc.body.append(heading,popoutVideo);
    syncPreviewWindow();
  });
  function stopCamera() {
    clearInterval(cameraWatch); cameraWatch = null;
    if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null; $('preview').srcObject = null; $('previewHint').hidden = false;
    syncPreviewWindow();
    $('cameraStop').disabled = true; $('cameraSelect').hidden = true;
  }
  async function openCamera(id) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera API unavailable. Open on localhost or HTTPS.');
    stopCamera();
    status('cameraStatus','Opening','wait');
    try {
      let devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const ovLabel = d => /ov.?580|nreal|xreal/i.test(d.label);
      if (!id) id = devices.find(ovLabel)?.deviceId;
      // Permission can be required before camera labels are exposed.
      if (!id && !devices.some(d => d.label)) {
        const permissionStream = await navigator.mediaDevices.getUserMedia({video:true,audio:false});
        permissionStream.getTracks().forEach(t => t.stop());
        devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
        id = devices.find(ovLabel)?.deviceId;
      }
      if (!id) {
        const select = $('cameraSelect'); select.replaceChildren();
        for (const d of devices) {
          const opt = document.createElement('option'); opt.value = d.deviceId; opt.textContent = d.label || 'Camera';
          select.appendChild(opt);
        }
        select.hidden = false;
        status('cameraStatus','Select camera','wait');
        $('cameraStart').textContent = 'Open selected camera';
        $('cameraStart').onclick = async () => {
          try { await openCamera(select.value); } catch (e) { log('Camera: ' + e.message); }
        };
        log('OV580 label not found. Select a camera from the list.');
        return;
      }
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video:{deviceId:{exact:id},width:{ideal:640},height:{ideal:481},frameRate:{ideal:Number($('cameraFps').value) || 60}},audio:false
      });
      const track = cameraStream.getVideoTracks()[0];
      const settings = track.getSettings();
      $('cameraFormat').textContent = 'Actual browser stream · ' + (settings.width || '?') + ' × ' +
        (settings.height || '?') + ' · ' + (settings.frameRate || '?') + ' fps';
      const select = $('cameraSelect'); select.replaceChildren();
      for (const d of devices) {
        const opt = document.createElement('option'); opt.value = d.deviceId; opt.textContent = d.label || 'Camera';
        opt.selected = d.deviceId === id; select.appendChild(opt);
      }
      select.hidden = false;
      $('preview').srcObject = cameraStream; $('preview').hidden = false;
      $('previewHint').hidden = true; syncPreviewWindow();
      $('cameraStop').disabled = false;
      await $('preview').play();
      status('cameraStatus','Waiting for frames','wait');
      log('Camera opened: ' + track.label + ' ' + JSON.stringify(track.getSettings()));
      track.onmute = () => { status('cameraStatus','Track muted','bad'); log('Camera track muted.'); };
      track.onunmute = () => { status('cameraStatus','Receiving','ok'); };
      const stream = cameraStream;
      const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 24;
      const ctx = canvas.getContext('2d', {willReadFrequently:true});
      let previous = -1, unchanged = 0;
      cameraWatch = setInterval(() => {
        if (cameraStream !== stream) return;
        const video = $('preview');
        if (!video.videoWidth || video.readyState < 2) {
          status('cameraStatus','No decoded frames','bad'); return;
        }
        if (video.currentTime === previous) unchanged++; else unchanged = 0;
        previous = video.currentTime;
        if (unchanged >= 3) { status('cameraStatus','Frames stalled','bad'); return; }
        try {
          ctx.drawImage(video,0,0,32,24);
          const data = ctx.getImageData(0,0,32,24).data;
          let sum = 0;
          for (let i=0; i<data.length; i+=4) sum += (data[i]+data[i+1]+data[i+2])/3;
          status('cameraStatus',sum/(data.length/4) < 3 ? 'Frames are near black' : 'Preview active',
            sum/(data.length/4) < 3 ? 'wait' : 'ok');
        } catch (e) { log('Frame check: ' + e.message); }
      }, 1000);
    } catch (e) {
      stopCamera(); status('cameraStatus',e.name || 'Camera error','bad');
      log('Camera: ' + e.message); throw e;
    }
  }
  bind('cameraStart', () => openCamera());
  $('cameraSelect').onchange = () => openCamera($('cameraSelect').value).catch(e => log(e.message));
  bind('cameraStop', () => { stopCamera(); status('cameraStatus','Stopped'); });
  async function tone(side) {
    audio = audio || new AudioContext();
    await audio.resume();
    const osc = audio.createOscillator(), gain = audio.createGain(), pan = audio.createStereoPanner();
    osc.frequency.value = 440; pan.pan.value = side;
    const t = audio.currentTime;
    gain.gain.setValueAtTime(0, t); gain.gain.linearRampToValueAtTime(0.07,t+0.05);
    gain.gain.setValueAtTime(0.07,t+0.4); gain.gain.linearRampToValueAtTime(0,t+0.5);
    osc.connect(gain).connect(pan).connect(audio.destination); osc.start(t); osc.stop(t+0.5);
    status('audioStatus','Tone played','ok'); log((side < 0 ? 'Left' : 'Right') + ' tone sent to system output.');
  }
  bind('audioLeft', () => tone(-1)); bind('audioRight', () => tone(1));
  bind('copy', async () => { await navigator.clipboard.writeText($('log').textContent); log('Log copied.'); });
  bind('clear', () => { $('log').textContent = ''; });
  window.addEventListener('pagehide', () => {
    stopHeartbeat(); stopCamera();
    if (patternWindow && !patternWindow.closed) patternWindow.close();
    if (streaming && ov) ovCommand(false).catch(() => {});
  });
  $('support').textContent = 'Web Serial: ' + (navigator.serial ? 'available' : 'unavailable') +
    ' · WebHID: ' + (navigator.hid ? 'available' : 'unavailable') + '. Use Chrome or Edge on localhost or HTTPS.';
  refresh();
}
