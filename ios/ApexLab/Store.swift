// On-phone storage in the app's Documents folder (backed up by iCloud/iTunes device backups):
//   raw/YYYY-MM-DD.jsonl      every frame exactly as received (source of truth, same format as the Mac collector)
//   samples/YYYY-MM-DD.csv    decoded history records: ts,hr,rr(|-separated),ax,ay,az,temp
//   kv/<key>.json             dashboard state (daily scores, activities, labels)
// All writes go through one serial queue; flush() forces data to disk (F_FULLFSYNC) BEFORE any ack.
import Foundation

final class Store {
    static let shared = Store()
    let root: URL
    private let q = DispatchQueue(label: "apexlab.store")
    private var rawHandle: FileHandle?, smpHandle: FileHandle?
    private var day = ""
    private var pendingRaw = Data(), pendingSmp = Data()
    private let dayFmt: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC"); f.dateFormat = "yyyy-MM-dd"; return f }()

    private init() {
        root = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        for d in ["raw", "samples", "kv"] {
            try? FileManager.default.createDirectory(at: root.appendingPathComponent(d), withIntermediateDirectories: true)
        }
    }

    // MARK: frames
    func addRaw(channel: String, frame: [UInt8]) {
        let line = "{\"rx\":\(String(format: "%.3f", Date().timeIntervalSince1970)),\"ch\":\"\(channel)\",\"f\":\"\(WP.hex(frame))\"}\n"
        q.sync { pendingRaw.append(line.data(using: .utf8)!) }
    }
    func addSample(_ h: WP.History) {
        let rr = h.rr.map(String.init).joined(separator: "|")
        let a = h.accel.map { "\($0.0),\($0.1),\($0.2)" } ?? ",,"
        let line = "\(h.ts),\(h.hr),\(rr),\(a),\(h.temp.map { String($0) } ?? "")\n"
        q.sync {
            pendingSmp.append(line.data(using: .utf8)!)
            let d = UserDefaults.standard, cur = d.double(forKey: "minNewTs")
            if cur == 0 || Double(h.ts) < cur { d.set(Double(h.ts), forKey: "minNewTs") }
        }
    }
    /// Write everything buffered and force it to stable storage. Throws if the disk write fails (then: no ack).
    func flush() throws {
        try q.sync {
            let today = dayFmt.string(from: Date())
            if today != day || rawHandle == nil {
                try rawHandle?.close(); try smpHandle?.close()
                rawHandle = try openAppend(root.appendingPathComponent("raw/\(today).jsonl"))
                smpHandle = try openAppend(root.appendingPathComponent("samples/\(today).csv"))
                day = today
            }
            if !pendingRaw.isEmpty { try rawHandle!.write(contentsOf: pendingRaw); pendingRaw.removeAll() }
            if !pendingSmp.isEmpty { try smpHandle!.write(contentsOf: pendingSmp); pendingSmp.removeAll() }
            for h in [rawHandle!, smpHandle!] {
                if fcntl(h.fileDescriptor, F_FULLFSYNC) != 0 { try h.synchronize() }
            }
        }
    }
    private func openAppend(_ url: URL) throws -> FileHandle {
        if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
        let h = try FileHandle(forWritingTo: url)
        let end = try h.seekToEnd()
        if end > 0 {  // an unclean stop can leave a torn last line: terminate it
            let r = try FileHandle(forReadingFrom: url); try r.seek(toOffset: end - 1)
            if r.readData(ofLength: 1) != Data([0x0A]) { try h.write(contentsOf: Data([0x0A])) }
            try r.close()
        }
        return h
    }

    // MARK: reads for the dashboard
    /// CSV rows with ts >= since, from the daily sample files that can contain them.
    func samples(since: Double) -> String {
        q.sync {
            let dir = root.appendingPathComponent("samples")
            let sinceDay = dayFmt.string(from: Date(timeIntervalSince1970: since - 86400))
            let files = ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [])
                .filter { $0.hasSuffix(".csv") && String($0.prefix(10)) >= sinceDay }.sorted()
            var out = ""
            for f in files {
                guard let s = try? String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8) else { continue }
                for line in s.split(separator: "\n") {
                    guard let c = line.firstIndex(of: ","), let ts = Double(line[..<c]), ts >= since else { continue }
                    out += line; out += "\n"
                }
            }
            return out
        }
    }
    var minNewTs: Double { UserDefaults.standard.double(forKey: "minNewTs") }
    func clearMinNew(upTo: Double) { q.sync { if minNewTs <= upTo { UserDefaults.standard.removeObject(forKey: "minNewTs") } } }

    // MARK: key/value
    private func kvURL(_ key: String) -> URL {
        let safe = key.filter { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
        return root.appendingPathComponent("kv/\(safe).json")
    }
    func kvGet(_ key: String) -> String? { try? String(contentsOf: kvURL(key), encoding: .utf8) }
    func kvSet(_ key: String, _ value: String) { try? value.write(to: kvURL(key), atomically: true, encoding: .utf8) }

    /// Files to share as a backup (raw = full history; kv = labels/scores).
    func exportURLs() -> [URL] {
        var urls: [URL] = []
        for d in ["raw", "kv"] {
            let dir = root.appendingPathComponent(d)
            for f in ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).sorted() { urls.append(dir.appendingPathComponent(f)) }
        }
        return urls
    }
}
