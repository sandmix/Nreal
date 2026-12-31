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
    const prefix = '\x02:' + category + ':' + command + ':' + data + ':0:';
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
  let mcu = null, ov = null, pending = null, ovPending = null, busy = false, sessionTimer = null;
  let sessionActive = false, streaming = false, sampleCount = 0, rateCount = 0;
  let lastRate = performance.now(), lastPaint = 0, cameraStream = null, audio = null;
  let writeQueue = Promise.resolve(), vsyncCount = 0;
  let serialPort = null, serialReader = null, serialReadTask = null;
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
  function refresh() {
    $('connectMcu').disabled = !navigator.hid || !!mcu || busy;
    $('closeMcu').disabled = !mcu || busy;
    $('queries').disabled = !mcu || busy;
    $('displayTest').disabled = !mcu || busy || !$('mode').dataset.raw;
    $('brightnessTest').disabled = !mcu || busy || !/^[0-7]$/.test($('bright').dataset.raw || '');
    $('session').disabled = !mcu || busy;
    $('connectImu').disabled = !navigator.hid || !!ov;
    $('closeImu').disabled = !ov || busy;
    $('stream').disabled = !ov || busy;
    $('calibration').disabled = !ov || busy || streaming;
    $('identify').disabled = !navigator.hid;
    $('serialConnect').disabled = !navigator.serial || !!serialPort;
    $('serialRead').disabled = !serialPort;
    $('serialClose').disabled = !serialPort;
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
  async function sendMcu(category, command, data = 'x') {
    const device = mcu;
    if (!device || !device.opened) throw new Error('MCU disconnected');
    const packet = LightProtocol.packet(category, command, data);
    const task = writeQueue.catch(() => {}).then(() => device.sendReport(0, packet));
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
    const p = LightProtocol.parse(bytes);
    if (!p) return;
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
      ? [{vendorId:0x0486,productId:0x573c},{vendorId:0x0486,productId:0x5740},
         {vendorId:0x0483,productId:0x5740},{vendorId:0x3318,productId:0x573c},{vendorId:0x3318,productId:0x5740}]
      : [{vendorId:0x05a9,productId:0x0680}];
    const device = await chooseHid(filters);
    if (!device) return;
    const reportId = kind === 'ov' ? profiles.ov.outputId : 0;
    const size = outputSize(device, reportId);
    if (kind === 'mcu' && size < 64) throw new Error('MCU requires a 64-byte output report with ID 0.');
    if (kind === 'ov' && size < 2) throw new Error('OV580 report ID 2 is unavailable. Check the selected interface.');
    await device.open();
    if (kind === 'mcu') {
      mcu = device; device.addEventListener('inputreport', onMcu);
      status('mcuStatus','Connected','ok');
    } else {
      ov = device; device.addEventListener('inputreport', onImu);
      status('imuStatus','Connected','ok');
    }
    log('Opened ' + kind + ' ' + (device.productName || 'HID device') + ' (output ' + size + ' bytes).');
    refresh();
  }
  async function stopSession() {
    clearInterval(sessionTimer); sessionTimer = null;
    if (sessionActive && mcu) {
      sessionActive = false;
      try { await request('1','L','0'); } catch (e) { log(e.message); }
      try { await request('1','N','0'); } catch (e) { log(e.message); }
    }
    $('session').textContent = 'Start sensor events';
  }
  async function closeMcu() {
    if (!mcu) return;
    await stopSession();
    const d = mcu; mcu = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(new Error('Disconnected')); pending = null; }
    d.removeEventListener('inputreport', onMcu);
    if (d.opened) await d.close();
    status('mcuStatus','Disconnected'); status('eventStatus','Waiting');
    delete $('mode').dataset.raw; delete $('bright').dataset.raw;
    for (const id of ['fw','sn','mode','bright','key','prox','ambient','vsync']) $(id).textContent = '—';
    refresh(); log('MCU closed.');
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
  bind('identify', async () => {
    const hex = n => n.toString(16).padStart(4,'0');
    const filters = Object.values(profiles).map(p => ({vendorId:p.vendorId,productId:p.productId}));
    const selected = await navigator.hid.requestDevice({filters});
    const devices = selected.length ? selected : await navigator.hid.getDevices();
    const known = devices.filter(d => Object.values(profiles).some(p => matchesProfile(d,p)));
    $('connectionInfo').textContent = known.length
      ? known.map(d => hex(d.vendorId) + ':' + hex(d.productId) + ' ' + (d.productName || 'HID')).join(' · ')
      : 'No previously authorized matching HID devices. Connect OV580 to grant access.';
    log($('connectionInfo').textContent);
  });
  bind('serialConnect', async () => {
    const port = await navigator.serial.requestPort({filters:[{usbVendorId:0x0483,usbProductId:0x5740}]});
    await port.open({baudRate:115200,flowControl:'none'});
    serialPort = port;
    $('connectionInfo').textContent = 'STM32 serial opened. Use Read serial version to query the MCU.';
    serialReadTask = (async () => {
      const reader = port.readable.getReader(); serialReader = reader;
      let buffer = [];
      try {
        while (true) {
          const {value,done} = await reader.read();
          if (done) break;
          if (!value) continue;
          buffer.push(...value);
          while (true) {
            const start = buffer.indexOf(2);
            if (start < 0) { buffer = []; break; }
            const end = buffer.indexOf(3, start + 1);
            if (end < 0) { buffer = buffer.slice(start, start + 4096); break; }
            const frame = LightProtocol.parse(Uint8Array.from(buffer.slice(start, end + 1)));
            buffer = buffer.slice(end + 1);
            if (frame && frame.category === '4' && frame.command === '5') {
              $('fw').textContent = frame.data;
              log('Serial firmware response: ' + frame.data);
            }
          }
        }
      } catch (e) { log('Serial read: ' + e.message); }
      finally { reader.releaseLock(); serialReader = null; }
    })();
    log('Serial MCU opened.');
  });
  bind('serialRead', async () => {
    if (!serialPort || !serialPort.writable) throw new Error('Serial port unavailable');
    const writer = serialPort.writable.getWriter();
    try { await writer.write(LightProtocol.packet('3','5')); }
    finally { writer.releaseLock(); }
    log('Serial firmware version query sent.');
  });
  bind('serialClose', async () => {
    if (!serialPort) return;
    if (serialReader) await serialReader.cancel();
    if (serialReadTask) await serialReadTask;
    await serialPort.close(); serialPort = null;
    $('connectionInfo').textContent = 'Serial closed.'; log('Serial port closed.');
  });
  async function exclusive(fn) {
    if (busy) return;
    busy = true; refresh();
    try { await fn(); } finally { busy = false; refresh(); }
  }
  bind('connectMcu', () => openDevice('mcu'));
  bind('connectImu', () => openDevice('ov'));
  bind('closeMcu', closeMcu);
  bind('closeImu', closeImu);
  bind('queries', () => exclusive(async () => {
    const checks = [
      ['fw','5'], ['sn','C'], ['mode','3'], ['bright','1']
    ];
    for (const [id, cmd] of checks) {
      try {
        const value = await request('3',cmd);
        if (!value) throw new Error('Empty response');
        $(id).textContent = value;
        if (id === 'mode') $(id).dataset.raw = value[0];
        if (id === 'bright') $(id).dataset.raw = value[0];
        log(id + ' read successfully.');
      } catch (e) {
        $(id).textContent = 'No response';
        if (id === 'mode') delete $(id).dataset.raw;
        if (id === 'bright') delete $(id).dataset.raw;
        log(e.message);
      }
    }
  }));
  bind('displayTest', () => exclusive(async () => {
    const original = $('mode').dataset.raw;
    if (!['1','2','3','4'].includes(original)) throw new Error('Read a known display mode first.');
    if (original === '1') { log('Already in 2D mode; no switch needed.'); return; }
    try {
      const r = await request('1','3','1');
      log('2D mode response: ' + r);
      await new Promise(resolve => setTimeout(resolve, 700));
    } finally {
      const r = await request('1','3',original);
      log('Restore mode response: ' + r);
      if (r[0] !== original) log('Warning: verify display mode manually.');
    }
  }));
  bind('brightnessTest', () => exclusive(async () => {
    const original = $('bright').dataset.raw;
    if (!/^[0-7]$/.test(original || '')) throw new Error('Read brightness first.');
    const next = String(Number(original) > 0 ? Number(original) - 1 : 1);
    try {
      const response = await request('1','1',next);
      log('Brightness test response: ' + response);
      await new Promise(resolve => setTimeout(resolve, 700));
    } finally {
      const response = await request('1','1',original);
      log('Brightness restore response: ' + response);
      if (response[0] !== original) log('Warning: check brightness manually.');
    }
  }));
  bind('session', () => exclusive(async () => {
    if (sessionActive) { await stopSession(); return; }
    await request('@','3','1');
    try {
      await request('1','L','1'); await request('1','N','1');
      sessionActive = true;
      sessionTimer = setInterval(() => {
        sendMcu('@','K').catch(e => log('Heartbeat: ' + e.message));
      }, 250);
      $('session').textContent = 'Stop sensor events';
      log('SDK heartbeat and sensor events enabled.');
    } catch (e) {
      try { await request('1','L','0'); } catch (_) {}
      try { await request('1','N','0'); } catch (_) {}
      throw e;
    }
  }));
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
      clearInterval(sessionTimer); sessionTimer = null; sessionActive = false; mcu = null;
      if (pending) { clearTimeout(pending.timer); pending.reject(new Error('MCU unplugged')); pending = null; }
      status('mcuStatus','Unplugged','bad'); $('session').textContent = 'Start sensor events';
      delete $('mode').dataset.raw;
      delete $('bright').dataset.raw;
    }
    if (event.device === ov) {
      ov = null; streaming = false; status('imuStatus','Unplugged','bad'); $('stream').textContent = 'Start IMU';
      if (ovPending) { clearTimeout(ovPending.timer); ovPending.reject(new Error('OV580 unplugged')); ovPending = null; }
    }
    refresh(); log('HID device disconnected.');
  });
  const pattern = $('pattern');
  bind('showPattern', async () => {
    const color = $('color').value;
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
  function stopCamera() {
    if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null; $('preview').srcObject = null; $('preview').hidden = true;
    $('cameraStop').disabled = true; $('cameraSelect').hidden = true;
  }
  async function openCamera(id) {
    stopCamera();
    cameraStream = await navigator.mediaDevices.getUserMedia({video: id ? {deviceId:{exact:id}} : true, audio:false});
    $('preview').srcObject = cameraStream; $('preview').hidden = false;
    $('cameraStop').disabled = false;
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    const select = $('cameraSelect'); select.replaceChildren();
    const current = cameraStream.getVideoTracks()[0].getSettings().deviceId;
    for (const d of devices) {
      const opt = document.createElement('option'); opt.value = d.deviceId; opt.textContent = d.label || 'Camera';
      opt.selected = d.deviceId === current; select.appendChild(opt);
    }
    select.hidden = false; status('cameraStatus','Preview active','ok');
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
    clearInterval(sessionTimer); stopCamera();
    if (streaming && ov) ovCommand(false).catch(() => {});
  });
  $('support').textContent = navigator.hid
    ? 'WebHID available. Connect each interface to begin.'
    : 'WebHID unavailable. Use desktop Chrome or Edge on localhost or a secure page.';
  refresh();
}
