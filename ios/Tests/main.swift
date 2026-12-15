// CI check: Swift protocol must produce byte-identical output to the verified Python implementation.
import Foundation
func unhex(_ s: String) -> [UInt8] { var o: [UInt8] = []; var i = s.startIndex
    while i < s.endIndex { let j = s.index(i, offsetBy: 2); o.append(UInt8(s[i..<j], radix: 16)!); i = j }; return o }
let v = try! JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
var fails = 0
func check(_ name: String, _ ok: Bool) { print((ok ? "PASS " : "FAIL ") + name); if !ok { fails += 1 } }
check("crc8", Int(WP.crc8(Array("123456789".utf8))) == v["crc8"] as! Int)
check("crc32", Int(WP.crc32(Array("123456789".utf8))) == v["crc32"] as! Int)
check("SET_CLOCK bytes", WP.hex(try! WP.setClock(seq: 7, ts: 1797314373)) == v["clock"] as! String)
check("HISTORICAL bytes", WP.hex(try! WP.historical(seq: 8)) == v["hist"] as! String)
check("BROADCAST_HR bytes", WP.hex(try! WP.broadcastHR(seq: 9)) == v["hr"] as! String)
check("ACK bytes", WP.hex(try! WP.ack(seq: 10, metaEnd: unhex(v["meta"] as! String))) == v["ack"] as! String)
var blocked = 0
for c: UInt8 in [0x19, 0x1D, 0x42] { do { _ = try WP.buildCommand(c, seq: 1) } catch { blocked += 1 } }
check("0x19/0x1D/unknown refused", blocked == 3)
let r = Reassembler(); let stream = unhex(v["stream"] as! String); var got: [[UInt8]] = []
var i = 0; while i < stream.count { got += r.feed(Array(stream[i..<min(i + 7, stream.count)])); i += 7 }
check("reassembly + resync + corrupt frame dropped", got.map(WP.hex) == (v["expect"] as! [String]) && r.badCRC32 == 1)
let real = unhex(v["real"] as! String), rp = v["real_parsed"] as! [String: Any]
check("real strap frame CRC", Reassembler().feed(real).count == 1)
if let h = WP.parseHistory(real) {
    check("real strap frame decode", Int(h.ts) == rp["ts"] as! Int && h.hr == rp["hr"] as! Int && h.rr.first == rp["rr0"] as? Int && h.temp == rp["temp"] as? Double)
} else { check("real strap frame decode", false) }
check("battery event", WP.parseBattery(unhex(v["bat"] as! String)) == 81.5)
let hrm = WP.parseHRM([0x10, 62, 0x00, 0x04]); check("HR measurement", hrm?.hr == 62 && hrm?.rr == [1000])
print(fails == 0 ? "ALL PASS" : "\(fails) FAILED"); exit(fails == 0 ? 0 : 1)
