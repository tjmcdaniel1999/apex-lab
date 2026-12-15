// CoreBluetooth session for the WHOOP 4.0 (Swift port of app/streamer.py), built for background use:
//  - remembers the strap and keeps a pending connect open, so iOS reconnects whenever it's in range (even in background)
//  - every connect: notifications on, battery read, SET_CLOCK, BROADCAST_HR, drain history
//  - drain: on each META END, data is flushed to disk FIRST, then acked (the ack lets the strap delete that batch);
//    a batch with a corrupt frame, a failed disk write or a dropped link is never acked
//  - drains again every 15 min (checked on each heart-rate notification, so it also runs in the background)
//  - any stall (write with no answer for 15 s, no data for 60 s) drops the link and reconnects fresh
import Foundation
import CoreBluetooth

final class Strap: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    static let shared = Strap()
    static let service = CBUUID(string: "61080001-8D6D-82B8-614A-1C8CB0F8DCC6")
    static let cmdChar = CBUUID(string: "61080002-8D6D-82B8-614A-1C8CB0F8DCC6")
    static let notify: [CBUUID: String] = [
        CBUUID(string: "61080003-8D6D-82B8-614A-1C8CB0F8DCC6"): "resp",
        CBUUID(string: "61080004-8D6D-82B8-614A-1C8CB0F8DCC6"): "event",
        CBUUID(string: "61080005-8D6D-82B8-614A-1C8CB0F8DCC6"): "data",
        CBUUID(string: "61080007-8D6D-82B8-614A-1C8CB0F8DCC6"): "diag",
    ]
    static let hrService = CBUUID(string: "180D"), hrChar = CBUUID(string: "2A37")
    static let batService = CBUUID(string: "180F"), batChar = CBUUID(string: "2A19")

    private let q = DispatchQueue(label: "apexlab.ble")
    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var cmd: CBCharacteristic?
    private var asm: [String: Reassembler] = [:]
    private var notifyPending = 0
    private var seq: UInt8 = 0
    private var writeQueue: [([UInt8], String)] = []
    private var writeInFlight: String?
    private var writeTimer: DispatchWorkItem?
    private var watchdog: DispatchSourceTimer?
    // drain state
    private var draining = false, drainStart = 0.0, lastDrainActivity = 0.0, lastDrainEnd = 0.0
    private var batchErrs = "", acked: [String: (at: Double, n: Int)] = [:], drainBatches = 0
    // live / status (read from any thread)
    private let lock = NSLock()
    private var _state = "starting", _battery: Double?, _lastSync: Double?, _lastEnd: String?, _hr: Int?, _rr: [Int] = [], _hrTs = 0.0, _lastRx = 0.0
    var onEvent: ((String) -> Void)?

    private override init() {
        super.init()
        _lastSync = UserDefaults.standard.object(forKey: "lastSync") as? Double
        _battery = UserDefaults.standard.object(forKey: "battery") as? Double
        central = CBCentralManager(delegate: self, queue: q, options: [CBCentralManagerOptionRestoreIdentifierKey: "apexlab.central"])
    }

    // MARK: status for the dashboard
    func status() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var s: [String: Any] = ["state": _state, "hr_ts": _hrTs, "rr": _rr, "min_new_ts": Store.shared.minNewTs]
        if let v = _battery { s["battery"] = v }; if let v = _lastSync { s["last_sync"] = v }
        if let v = _lastEnd { s["last_end_reason"] = v }; if let v = _hr { s["hr"] = v }
        return s
    }
    private func set(_ st: String) { lock.lock(); _state = st; lock.unlock(); onEvent?("state") }
    private func now() -> Double { Date().timeIntervalSince1970 }

    // MARK: public actions
    func syncNow() { q.async { if self.peripheral?.state == .connected && self.cmd != nil { if !self.draining { self.startDrain() } } else { self.begin() } } }
    func forget() { q.async {
        UserDefaults.standard.removeObject(forKey: "strapId")
        if let p = self.peripheral { self.central.cancelPeripheralConnection(p) }
        self.peripheral = nil; self.begin() } }

    // MARK: connection lifecycle
    private func begin() {
        guard central.state == .poweredOn else { return }
        if let p = peripheral, p.state == .connected || p.state == .connecting { return }
        if let s = UserDefaults.standard.string(forKey: "strapId"), let id = UUID(uuidString: s),
           let p = central.retrievePeripherals(withIdentifiers: [id]).first {
            connect(p); return
        }
        if let p = central.retrieveConnectedPeripherals(withServices: [Strap.service]).first { connect(p); return }
        set("scanning")
        central.scanForPeripherals(withServices: [Strap.service], options: nil)   // service filter works in background
    }
    private func connect(_ p: CBPeripheral) {
        peripheral = p; p.delegate = self
        set("connecting")
        central.connect(p, options: nil)   // never times out: iOS completes it whenever the strap is in range
    }
    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        switch c.state {
        case .poweredOn: begin()
        case .unauthorized: set("unauthorized")
        case .poweredOff: set("off")
        case .unsupported: set("unsupported")
        default: break
        }
    }
    func centralManager(_ c: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let ps = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral], let p = ps.first {
            peripheral = p; p.delegate = self
        }
    }
    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData: [String: Any], rssi: NSNumber) {
        c.stopScan()
        UserDefaults.standard.set(p.identifier.uuidString, forKey: "strapId")
        connect(p)
    }
    func centralManager(_ c: CBCentralManager, didConnect p: CBPeripheral) {
        set("connecting"); asm = [:]; cmd = nil; notifyPending = 0; writeQueue = []; writeInFlight = nil
        markRx(); startWatchdog()
        p.discoverServices([Strap.service, Strap.hrService, Strap.batService])
    }
    func centralManager(_ c: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) { ended("connect failed: \(error?.localizedDescription ?? "?")") }
    func centralManager(_ c: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) { ended(error.map { "disconnected: \($0.localizedDescription)" } ?? "disconnected") }

    /// Session over for any reason: drop state, keep data, and wait for the strap again.
    private func ended(_ reason: String) {
        lock.lock(); _lastEnd = reason; lock.unlock()
        try? Store.shared.flush()
        draining = false; writeTimer?.cancel(); watchdog?.cancel(); watchdog = nil; cmd = nil
        set("waiting")
        q.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self = self else { return }
            if let p = self.peripheral { if p.state == .disconnected { self.connect(p) } } else { self.begin() }
        }
    }
    private func drop(_ reason: String) {
        lock.lock(); _lastEnd = reason; lock.unlock()
        if let p = peripheral { central.cancelPeripheralConnection(p) }   // didDisconnect -> ended -> reconnect
    }

    // MARK: discovery
    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        for s in p.services ?? [] {
            if s.uuid == Strap.service { p.discoverCharacteristics(nil, for: s) }
            else if s.uuid == Strap.hrService { p.discoverCharacteristics([Strap.hrChar], for: s) }
            else if s.uuid == Strap.batService { p.discoverCharacteristics([Strap.batChar], for: s) }
        }
    }
    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        for c in s.characteristics ?? [] {
            if c.uuid == Strap.cmdChar { cmd = c }
            else if let ch = Strap.notify[c.uuid] { asm[ch] = Reassembler(); notifyPending += 1; p.setNotifyValue(true, for: c) }
            else if c.uuid == Strap.hrChar { p.setNotifyValue(true, for: c) }
            else if c.uuid == Strap.batChar { p.readValue(for: c) }
        }
    }
    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor c: CBCharacteristic, error: Error?) {
        guard Strap.notify[c.uuid] != nil else { return }
        if let e = error { drop("notify failed: \(e.localizedDescription)"); return }
        notifyPending -= 1
        if notifyPending == 0 && cmd != nil { sessionStart() }
    }
    private func sessionStart() {
        set("connected")
        do {
            try send(WP.setClock(seq: nextSeq(), ts: UInt32(now())), "SET_CLOCK")   // strap won't store history with an invalid clock
            try send(WP.broadcastHR(seq: nextSeq()), "BROADCAST_HR")
        } catch { drop("command refused: \(error)"); return }
        startDrain()
    }

    // MARK: writes (always with response; one in flight; 15 s timeout)
    private func nextSeq() -> UInt8 { seq = seq &+ 1; return seq }
    private func send(_ frame: [UInt8], _ what: String) throws {
        if WP.hardBlocked.contains(frame[6]) { throw WP.Blocked(cmd: frame[6]) }
        writeQueue.append((frame, what)); pumpWrites()
    }
    private func pumpWrites() {
        guard writeInFlight == nil, !writeQueue.isEmpty, let p = peripheral, let c = cmd else { return }
        let (frame, what) = writeQueue.removeFirst()
        writeInFlight = what
        p.writeValue(Data(frame), for: c, type: .withResponse)
        let t = DispatchWorkItem { [weak self] in self?.drop("timeout: write \(what)") }
        writeTimer = t; q.asyncAfter(deadline: .now() + 15, execute: t)
    }
    func peripheral(_ p: CBPeripheral, didWriteValueFor c: CBCharacteristic, error: Error?) {
        writeTimer?.cancel(); let what = writeInFlight ?? "?"; writeInFlight = nil
        if let e = error { drop("write \(what) failed: \(e.localizedDescription)"); return }
        pumpWrites()
    }

    // MARK: incoming data
    private func markRx() { lock.lock(); _lastRx = now(); lock.unlock() }
    func peripheral(_ p: CBPeripheral, didUpdateValueFor c: CBCharacteristic, error: Error?) {
        guard error == nil, let v = c.value else { return }
        let bytes = [UInt8](v); markRx()
        if c.uuid == Strap.hrChar {
            if let m = WP.parseHRM(bytes), m.hr > 0 {
                lock.lock(); _hr = m.hr; _rr = m.rr; _hrTs = now(); lock.unlock()
                if !draining && cmd != nil && now() - lastDrainEnd > 900 { startDrain() }   // periodic drain, works in background
            }
            return
        }
        if c.uuid == Strap.batChar, let b = bytes.first { setBattery(Double(b)); return }
        guard let ch = Strap.notify[c.uuid], let r = asm[ch] else { return }
        for f in r.feed(bytes) { handle(ch, f) }
    }
    private func setBattery(_ b: Double) { lock.lock(); _battery = b; lock.unlock(); UserDefaults.standard.set(b, forKey: "battery") }
    private func handle(_ ch: String, _ f: [UInt8]) {
        let t = f[4]
        if t == WP.pktConsole { return }
        if t == WP.pktHistory || t == WP.pktMeta || t == WP.pktEvent || t == WP.pktResp { Store.shared.addRaw(channel: ch, frame: f) }
        if t == WP.pktHistory {
            lastDrainActivity = now()
            if let h = WP.parseHistory(f), Double(h.ts) > 1_577_836_800, Double(h.ts) < now() + 86400 { Store.shared.addSample(h) }
        } else if t == WP.pktMeta {
            if draining { onMeta(f) }
        } else if t == WP.pktEvent, let b = WP.parseBattery(f) { setBattery(b) }
    }

    // MARK: drain
    private func startDrain() {
        guard !draining else { return }
        draining = true; drainStart = now(); lastDrainActivity = now(); acked = [:]; drainBatches = 0
        batchErrs = asm["data"]?.errorSignature ?? ""
        set("syncing")
        do { try send(WP.historical(seq: nextSeq()), "HISTORICAL") } catch { drop("command refused"); return }
    }
    private func onMeta(_ f: [UInt8]) {
        let kind = f[6], data = asm["data"]
        if kind == WP.metaStart { lastDrainActivity = now(); batchErrs = data?.errorSignature ?? ""; return }
        if kind == WP.metaComplete { finishDrain(complete: true); return }
        guard kind == WP.metaEnd, f.count >= 25 else { return }
        let tok = WP.hex(Array(f[17..<25]))
        if let seen = acked[tok] {   // strap repeats END until it hears the ack; re-ack at most twice if it seems lost
            if now() - seen.at > 3 && seen.n < 3 {
                acked[tok] = (now(), seen.n + 1); try? send(WP.ack(seq: nextSeq(), metaEnd: f), "re-ACK")
            }
            return
        }
        lastDrainActivity = now()
        do { try Store.shared.flush() } catch { drop("disk write failed; not acking"); return }   // durable BEFORE the strap may delete it
        guard peripheral?.state == .connected else { return }
        if (data?.errorSignature ?? "") != batchErrs { drop("corrupt frame in batch; not acking (strap keeps it)"); return }
        acked[tok] = (now(), 1); drainBatches += 1
        do { try send(WP.ack(seq: nextSeq(), metaEnd: f), "ACK") } catch { drop("command refused") }
    }
    private func finishDrain(complete: Bool) {
        guard draining else { return }
        draining = false; lastDrainEnd = now()
        try? Store.shared.flush()
        lock.lock(); _lastSync = now(); lock.unlock()
        UserDefaults.standard.set(now(), forKey: "lastSync")
        set("live"); onEvent?("synced")
    }

    // MARK: watchdog (drain idle end, stalled link)
    private func startWatchdog() {
        watchdog?.cancel()
        let t = DispatchSource.makeTimerSource(queue: q)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in
            guard let self = self else { return }
            let n = self.now()
            if self.draining && (n - self.lastDrainActivity > 20 || n - self.drainStart > 1800) { self.finishDrain(complete: false) }
            self.lock.lock(); let rx = self._lastRx; self.lock.unlock()
            if self.peripheral?.state == .connected && n - rx > 60 { self.drop("link silent > 60 s") }
            if !self.draining { try? Store.shared.flush() }
        }
        t.resume(); watchdog = t
    }
}
