// WHOOP 4.0 wire protocol (Swift port of app/protocol.py). Pure Foundation so it can be unit-tested.
// Read-only by design: only SET_CLOCK, BROADCAST_HR, HISTORICAL and HISTORICAL_ACK can ever be built;
// erase (0x19) and reboot (0x1D) are hard-blocked.
import Foundation

enum WP {
    static let SOF: UInt8 = 0xAA
    static let pktCommand: UInt8 = 0x23, pktResp: UInt8 = 0x24, pktHistory: UInt8 = 0x2F
    static let pktEvent: UInt8 = 0x30, pktMeta: UInt8 = 0x31, pktConsole: UInt8 = 0x32
    static let metaStart: UInt8 = 1, metaEnd: UInt8 = 2, metaComplete: UInt8 = 3
    static let eventBattery: UInt8 = 3
    static let cmdSetClock: UInt8 = 0x0A, cmdBroadcastHR: UInt8 = 0x0E
    static let cmdHistorical: UInt8 = 0x16, cmdHistoricalAck: UInt8 = 0x17
    static let hardBlocked: Set<UInt8> = [0x19, 0x1D]
    static let allowed: Set<UInt8> = [0x0A, 0x0E, 0x16, 0x17]
    static let maxFrame = 4096

    struct Blocked: Error { let cmd: UInt8 }

    static func crc8(_ d: [UInt8]) -> UInt8 {
        var c: UInt8 = 0
        for b in d { c ^= b; for _ in 0..<8 { c = (c & 0x80) != 0 ? (c << 1) ^ 0x07 : c << 1 } }
        return c
    }
    static let crcTable: [UInt32] = (0..<256).map { n -> UInt32 in
        var c = UInt32(n); for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB88320 ^ (c >> 1) : c >> 1 }; return c
    }
    static func crc32(_ d: [UInt8]) -> UInt32 {
        var c: UInt32 = 0xFFFF_FFFF
        for b in d { c = crcTable[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
        return c ^ 0xFFFF_FFFF
    }
    static func le16(_ v: UInt16) -> [UInt8] { [UInt8(v & 0xFF), UInt8(v >> 8)] }
    static func le32(_ v: UInt32) -> [UInt8] { (0..<4).map { UInt8((v >> (8 * UInt32($0))) & 0xFF) } }

    static func encodeFrame(_ inner: [UInt8]) -> [UInt8] {
        let len = le16(UInt16(inner.count + 4))
        return [SOF] + len + [crc8(len)] + inner + le32(crc32(inner))
    }
    static func buildCommand(_ cmd: UInt8, seq: UInt8, payload: [UInt8] = []) throws -> [UInt8] {
        if hardBlocked.contains(cmd) || !allowed.contains(cmd) { throw Blocked(cmd: cmd) }
        let f = encodeFrame([pktCommand, seq, cmd] + payload)
        if hardBlocked.contains(f[6]) { throw Blocked(cmd: f[6]) }
        return f
    }
    static func setClock(seq: UInt8, ts: UInt32) throws -> [UInt8] { try buildCommand(cmdSetClock, seq: seq, payload: le32(ts) + [1]) }
    static func historical(seq: UInt8) throws -> [UInt8] { try buildCommand(cmdHistorical, seq: seq, payload: [0]) }
    static func broadcastHR(seq: UInt8, on: Bool = true) throws -> [UInt8] { try buildCommand(cmdBroadcastHR, seq: seq, payload: [on ? 1 : 0]) }
    static func ack(seq: UInt8, metaEnd: [UInt8]) throws -> [UInt8] {
        guard metaEnd.count >= 25 else { throw Blocked(cmd: cmdHistoricalAck) }
        return try buildCommand(cmdHistoricalAck, seq: seq, payload: [1] + Array(metaEnd[17..<25]))
    }

    static func u16(_ f: [UInt8], _ o: Int) -> UInt16 { UInt16(f[o]) | (UInt16(f[o + 1]) << 8) }
    static func u32(_ f: [UInt8], _ o: Int) -> UInt32 { (0..<4).reduce(UInt32(0)) { $0 | (UInt32(f[o + $1]) << (8 * UInt32($1))) } }
    static func f32(_ f: [UInt8], _ o: Int) -> Float { Float(bitPattern: u32(f, o)) }

    struct History { let ts: UInt32; let hr: Int; let rr: [Int]; let accel: (Float, Float, Float)?; let temp: Double? }
    static func parseHistory(_ f: [UInt8]) -> History? {
        guard f.count >= 24, f[4] == pktHistory else { return nil }
        let n = Int(f[22]); var rr: [Int] = []
        for k in 0..<min(n, 8) { let o = 23 + 2 * k; if o + 2 <= f.count - 4 { let v = Int(u16(f, o)); if v != 0 { rr.append(v) } } }
        let accel: (Float, Float, Float)? = f.count >= 56 ? (f32(f, 40), f32(f, 44), f32(f, 48)) : nil
        var temp: Double? = nil
        if f.count >= 82 { let v = Double(u16(f, 76)) / 10.0; if v >= 20 && v <= 42 { temp = v } }   // skin temp (beta)
        return History(ts: u32(f, 11), hr: Int(f[21]), rr: rr, accel: accel, temp: temp)
    }
    static func parseBattery(_ f: [UInt8]) -> Double? {
        guard f.count >= 23, f[4] == pktEvent, f[6] == eventBattery else { return nil }
        return Double(u16(f, 17)) / 10.0
    }
    static func parseHRM(_ d: [UInt8]) -> (hr: Int, rr: [Int])? {
        guard d.count >= 2 else { return nil }
        let flags = d[0]; var i: Int; let hr: Int
        if flags & 1 != 0 { guard d.count >= 3 else { return nil }; hr = Int(u16(d, 1)); i = 3 } else { hr = Int(d[1]); i = 2 }
        if flags & 8 != 0 { i += 2 }
        var rr: [Int] = []
        if flags & 0x10 != 0 { while i + 1 < d.count { rr.append(Int((Double(u16(d, i)) * 1000.0 / 1024.0).rounded())); i += 2 } }
        return (hr, rr)
    }
    static func hex(_ b: [UInt8]) -> String { b.map { String(format: "%02x", $0) }.joined() }
}

final class Reassembler {
    private var buf: [UInt8] = []
    private(set) var good = 0, badHeader = 0, badCRC32 = 0, skipped = 0
    var errorSignature: String { "\(badHeader),\(badCRC32),\(skipped)" }
    func feed(_ chunk: [UInt8]) -> [[UInt8]] {
        buf += chunk
        var out: [[UInt8]] = []
        while true {
            guard let i = buf.firstIndex(of: WP.SOF) else { skipped += buf.count; buf.removeAll(); break }
            if i > 0 { skipped += i; buf.removeFirst(i) }
            if buf.count < 4 { break }
            if WP.crc8([buf[1], buf[2]]) != buf[3] { badHeader += 1; buf.removeFirst(); continue }
            let n = Int(buf[1]) | (Int(buf[2]) << 8)
            if n < 7 || n > WP.maxFrame { badHeader += 1; buf.removeFirst(); continue }
            let total = 4 + n
            if buf.count < total { break }
            let frame = Array(buf[0..<total]), inner = Array(frame[4..<(total - 4)])
            if WP.crc32(inner) != WP.u32(frame, total - 4) { badCRC32 += 1; buf.removeFirst(); continue }
            buf.removeFirst(total); good += 1; out.append(frame)
        }
        return out
    }
}
