import AppKit
import CoreGraphics
import Foundation

// Clean-room macOS native NDJSON daemon matching skydive-win.cs protocol.

let KEY_CODES: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24, "9": 25, "7": 26, "minus": 27, "8": 28, "0": 29,
    "o": 31, "u": 32, "i": 34, "p": 35, "enter": 36, "return": 36, "l": 37, "j": 38, "k": 40,
    "n": 45, "m": 46, "tab": 48, "space": 49, "backspace": 51, "esc": 53, "escape": 53,
    "cmd": 55, "command": 55, "meta": 55, "super": 55, "win": 55,
    "shift": 56, "lshift": 56, "caps": 57, "alt": 58, "option": 58, "ctrl": 59, "control": 59,
    "delete": 117, "del": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
]

func writeJSON(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
    }
}

func listWindows() -> [[String: Any]] {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [[String: Any]] = []
    for info in list {
        let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        guard let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let x = (bounds["X"] as? NSNumber)?.intValue,
              let y = (bounds["Y"] as? NSNumber)?.intValue,
              let w = (bounds["Width"] as? NSNumber)?.intValue,
              let h = (bounds["Height"] as? NSNumber)?.intValue,
              w >= 64, h >= 64 else { continue }
        let wid = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
        let owner = (info[kCGWindowOwnerName as String] as? String) ?? ""
        let name = (info[kCGWindowName as String] as? String) ?? ""
        let title = name.isEmpty ? owner : name
        let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
        out.append([
            "id": wid, "title": title, "process": owner, "pid": pid,
            "x": x, "y": y, "w": w, "h": h, "focused": pid == Int(frontPid)
        ])
    }
    return out
}

func resolveWindow(_ hint: Any?) -> [String: Any]? {
    guard let hint = hint else { return nil }
    let wins = listWindows()
    if let num = hint as? NSNumber {
        return wins.first { ($0["id"] as? Int) == num.intValue }
    }
    let needle = String(describing: hint).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if needle.isEmpty { return nil }
    if let wid = Int(needle), let match = wins.first(where: { ($0["id"] as? Int) == wid }) {
        return match
    }
    return wins.first {
        let t = (($0["title"] as? String) ?? "").lowercased()
        let p = (($0["process"] as? String) ?? "").lowercased()
        return t.contains(needle) || p.contains(needle)
    }
}

func computeDHash(_ cgImg: CGImage) -> String {
    let w = 9, h = 8
    var pixels = [UInt8](repeating: 0, count: w * h)
    let cs = CGColorSpaceCreateDeviceGray()
    if let ctx = CGContext(data: &pixels, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: cs, bitmapInfo: CGImageAlphaInfo.none.rawValue) {
        ctx.interpolationQuality = .medium
        ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: w, height: h))
    }
    var hash: UInt64 = 0
    var bit: UInt64 = 0
    for y in 0..<h {
        for x in 0..<8 {
            if pixels[y * w + x] > pixels[y * w + x + 1] {
                hash |= (1 << bit)
            }
            bit += 1
        }
    }
    return String(format: "%016llx", hash)
}

func captureFrame(_ p: [String: Any]) throws -> [String: Any] {
    let t0 = Date()
    let maxSide = max(128, (p["max_side"] as? NSNumber)?.intValue ?? 512)
    let quality = max(0.3, min(0.95, Double((p["quality"] as? NSNumber)?.intValue ?? 72) / 100.0))

    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    var rectX = Int(mainBounds.origin.x), rectY = Int(mainBounds.origin.y)
    var rectW = Int(mainBounds.size.width), rectH = Int(mainBounds.size.height)
    var focused = true
    var args = ["-x", "-t", "jpg"]

    if let winHint = p["window"] {
        guard let w = resolveWindow(winHint) else {
            throw NSError(domain: "riprod", code: 1, userInfo: [NSLocalizedDescriptionKey: "Window not found for capture"])
        }
        rectX = (w["x"] as? Int) ?? 0
        rectY = (w["y"] as? Int) ?? 0
        rectW = max(1, (w["w"] as? Int) ?? rectW)
        rectH = max(1, (w["h"] as? Int) ?? rectH)
        focused = (w["focused"] as? Bool) ?? true
        args += ["-R", "\(rectX),\(rectY),\(rectW),\(rectH)"]
    }

    let tmpPath = NSTemporaryDirectory() + "riprod-cap-\(UUID().uuidString).jpg"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }
    args.append(tmpPath)

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = args
    try proc.run()
    proc.waitUntilExit()
    if proc.terminationStatus != 0 {
        throw NSError(domain: "riprod", code: 2, userInfo: [NSLocalizedDescriptionKey: "screencapture failed (grant Screen Recording permission in System Settings > Privacy & Security)"])
    }

    guard let rawData = try? Data(contentsOf: URL(fileURLWithPath: tmpPath)),
          let nsImg = NSImage(data: rawData),
          let cgRaw = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        throw NSError(domain: "riprod", code: 3, userInfo: [NSLocalizedDescriptionKey: "Failed to decode captured image"])
    }

    let scale = min(1.0, Double(maxSide) / Double(max(cgRaw.width, cgRaw.height)))
    let outW = max(1, Int(round(Double(cgRaw.width) * scale)))
    let outH = max(1, Int(round(Double(cgRaw.height) * scale)))

    var finalCG = cgRaw
    if outW != cgRaw.width || outH != cgRaw.height {
        let cs = CGColorSpaceCreateDeviceRGB()
        if let ctx = CGContext(data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
            ctx.interpolationQuality = .medium
            ctx.draw(cgRaw, in: CGRect(x: 0, y: 0, width: outW, height: outH))
            if let scaled = ctx.makeImage() { finalCG = scaled }
        }
    }

    let dhash = computeDHash(finalCG)
    let rep = NSBitmapImageRep(cgImage: finalCG)
    guard let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]) else {
        throw NSError(domain: "riprod", code: 4, userInfo: [NSLocalizedDescriptionKey: "JPEG encoding failed"])
    }
    let ms = round(Date().timeIntervalSince(t0) * 10000.0) / 10.0
    return [
        "width": outW, "height": outH,
        "rect": ["x": rectX, "y": rectY, "w": rectW, "h": rectH],
        "focused": focused,
        "dhash": dhash,
        "bytes_len": jpegData.count,
        "capture_ms": ms,
        "base64": jpegData.base64EncodedString()
    ]
}

func activateWindow(_ p: [String: Any]) throws -> [String: Any] {
    guard let w = resolveWindow(p["window"]), let pid = w["pid"] as? Int else {
        throw NSError(domain: "riprod", code: 5, userInfo: [NSLocalizedDescriptionKey: "Window not found"])
    }
    if let app = NSRunningApplication(processIdentifier: pid_t(pid)) {
        app.activate()
    }
    return ["id": (w["id"] as? Int) ?? 0, "activated": true]
}

func launchApp(_ p: [String: Any]) throws -> [String: Any] {
    let app = (p["app"] as? String) ?? ""
    if app.isEmpty { throw NSError(domain: "riprod", code: 6, userInfo: [NSLocalizedDescriptionKey: "app is required"]) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-a", app]
    try proc.run()
    proc.waitUntilExit()
    return ["launched": app, "pid": Int(proc.processIdentifier)]
}

func postMouse(_ type: CGEventType, x: Int, y: Int, button: CGMouseButton = .left, clickState: Int64 = 1) {
    let pt = CGPoint(x: Double(x), y: Double(y))
    if let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: button) {
        ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        ev.post(tap: .cghidEventTap)
    }
}

func postKey(_ code: CGKeyCode, down: Bool, flags: CGEventFlags = []) {
    if let ev = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) {
        if !flags.isEmpty { ev.flags = flags }
        ev.post(tap: .cghidEventTap)
    }
}

func parseKeys(_ a: [String: Any]) -> [String] {
    var out: [String] = []
    if let arr = a["keys"] as? [Any] {
        for item in arr {
            for part in String(describing: item).split(separator: "+") {
                let s = part.trimmingCharacters(in: .whitespaces).lowercased()
                if !s.isEmpty { out.append(s) }
            }
        }
    } else if let k = a["key"] as? String {
        for part in k.split(separator: "+") {
            let s = part.trimmingCharacters(in: .whitespaces).lowercased()
            if !s.isEmpty { out.append(s) }
        }
    }
    return out
}

func flagsForKeys(_ keys: [String]) -> CGEventFlags {
    var f: CGEventFlags = []
    for k in keys {
        if k == "cmd" || k == "command" || k == "meta" || k == "super" { f.insert(.maskCommand) }
        if k == "ctrl" || k == "control" { f.insert(.maskControl) }
        if k == "alt" || k == "option" { f.insert(.maskAlternate) }
        if k == "shift" || k == "lshift" { f.insert(.maskShift) }
    }
    return f
}

func sleepChecked(_ ms: Int, abortOnEscape: Bool) throws {
    var rem = max(0, min(ms, 8000))
    while rem > 0 {
        if abortOnEscape && CGEventSource.keyState(.combinedSessionState, key: 53) {
            throw NSError(domain: "riprod", code: 99, userInfo: [NSLocalizedDescriptionKey: "USER_ESCAPE_INTERRUPT"])
        }
        let slice = min(rem, 25)
        usleep(useconds_t(slice * 1000))
        rem -= slice
    }
}

func releaseAll() -> [String: Any] {
    for k in ["w", "a", "s", "d", "space", "shift", "ctrl", "alt", "cmd"] {
        if let code = KEY_CODES[k] { postKey(code, down: false) }
    }
    let pos = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)
    postMouse(.leftMouseUp, x: Int(pos.x), y: Int(pos.y), button: .left)
    postMouse(.rightMouseUp, x: Int(pos.x), y: Int(pos.y), button: .right)
    return ["released": true]
}

func execBatch(_ p: [String: Any]) throws -> [String: Any] {
    let abortOnEsc = (p["abort_on_escape"] as? Bool) ?? true
    guard let actions = p["actions"] as? [[String: Any]] else {
        throw NSError(domain: "riprod", code: 7, userInfo: [NSLocalizedDescriptionKey: "actions array is required"])
    }
    let tAll = Date()
    var results: [[String: Any]] = []
    for a in actions {
        guard let op = (a["op"] as? String)?.lowercased() else { continue }
        let t0 = Date()
        var heldCodes: [CGKeyCode] = []
        var heldBtn: (CGEventType, CGMouseButton)? = nil
        defer {
            if let (upType, btn) = heldBtn {
                let pos = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)
                postMouse(upType, x: Int(pos.x), y: Int(pos.y), button: btn)
            }
            for code in heldCodes.reversed() { postKey(code, down: false) }
        }
        switch op {
        case "click":
            let cx = (a["x"] as? NSNumber)?.intValue ?? 0
            let cy = (a["y"] as? NSNumber)?.intValue ?? 0
            let btnStr = ((a["button"] as? String) ?? "left").lowercased()
            let count = max(1, min(3, (a["count"] as? NSNumber)?.intValue ?? 1))
            let btn: CGMouseButton = btnStr == "right" ? .right : (btnStr == "middle" ? .center : .left)
            let downT: CGEventType = btnStr == "right" ? .rightMouseDown : (btnStr == "middle" ? .otherMouseDown : .leftMouseDown)
            let upT: CGEventType = btnStr == "right" ? .rightMouseUp : (btnStr == "middle" ? .otherMouseUp : .leftMouseUp)
            postMouse(.mouseMoved, x: cx, y: cy)
            usleep(15_000)
            for i in 1...count {
                postMouse(downT, x: cx, y: cy, button: btn, clickState: Int64(i))
                usleep(25_000)
                postMouse(upT, x: cx, y: cy, button: btn, clickState: Int64(i))
                if i < count { usleep(45_000) }
            }
        case "move":
            postMouse(.mouseMoved, x: (a["x"] as? NSNumber)?.intValue ?? 0, y: (a["y"] as? NSNumber)?.intValue ?? 0)
        case "drag":
            let fx = (a["from_x"] as? NSNumber)?.intValue ?? 0, fy = (a["from_y"] as? NSNumber)?.intValue ?? 0
            let tx = (a["to_x"] as? NSNumber)?.intValue ?? 0, ty = (a["to_y"] as? NSNumber)?.intValue ?? 0
            let steps = max(2, min(40, (a["steps"] as? NSNumber)?.intValue ?? 12))
            postMouse(.mouseMoved, x: fx, y: fy)
            usleep(20_000)
            postMouse(.leftMouseDown, x: fx, y: fy, button: .left)
            heldBtn = (.leftMouseUp, .left)
            for i in 1...steps {
                let nx = fx + Int(round(Double(tx - fx) * Double(i) / Double(steps)))
                let ny = fy + Int(round(Double(ty - fy) * Double(i) / Double(steps)))
                postMouse(.leftMouseDragged, x: nx, y: ny, button: .left)
                try sleepChecked(12, abortOnEscape: abortOnEsc)
            }
            postMouse(.leftMouseUp, x: tx, y: ty, button: .left)
            heldBtn = nil
        case "scroll":
            if let sx = (a["x"] as? NSNumber)?.intValue, let sy = (a["y"] as? NSNumber)?.intValue {
                postMouse(.mouseMoved, x: sx, y: sy)
            }
            let notches = Int32((a["notches"] as? NSNumber)?.intValue ?? 0)
            if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: notches * 3, wheel2: 0, wheel3: 0) {
                ev.post(tap: .cghidEventTap)
            }
        case "type", "type_human":
            let text = ((a["text"] as? String) ?? "").replacingOccurrences(of: "\r", with: "")
            let human = op == "type_human" || ((a["human"] as? Bool) ?? false)
            let wpm = max(20, min(200, (a["wpm"] as? NSNumber)?.intValue ?? 75))
            let typoRate = max(0.0, min(0.25, (a["typo_rate"] as? NSNumber)?.doubleValue ?? 0.035))
            let baseMs = 60000.0 / Double(wpm * 5)
            let qwerty: [Character: String] = [
                "a": "qwsz", "b": "vghn", "c": "xdfv", "d": "erfcxs", "e": "wsdr", "f": "rtgvcd", "g": "tyhbvf",
                "h": "yujnbg", "i": "ujko", "j": "uikmnh", "k": "iolmj", "l": "opk", "m": "njk", "n": "bhjm",
                "o": "iklp", "p": "ol", "q": "wa", "r": "edft", "s": "wedxza", "t": "rfgy", "u": "yhji",
                "v": "cfgb", "w": "qase", "x": "zsdc", "y": "tghu", "z": "asx"
            ]
            func sendOne(_ c: Character, _ holdUs: UInt32) {
                if c == "\n" {
                    postKey(36, down: true)
                    if holdUs > 0 { usleep(holdUs) }
                    postKey(36, down: false)
                } else {
                    for scalar in String(c).utf16 {
                        var u = scalar
                        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) { down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); down.post(tap: .cghidEventTap) }
                        if holdUs > 0 { usleep(holdUs) }
                        if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) { up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); up.post(tap: .cghidEventTap) }
                    }
                }
            }
            let chars = Array(text)
            var burstMult = 1.0
            for i in 0..<chars.count {
                let ch = chars[i]
                if i % 7 == 0 { burstMult = Double.random(in: 0.78...1.22) }
                if human && abortOnEsc && CGEventSource.keyState(.combinedSessionState, key: 53) {
                    throw NSError(domain: "riprod", code: 99, userInfo: [NSLocalizedDescriptionKey: "USER_ESCAPE_INTERRUPT"])
                }
                if human && typoRate > 0 && ch.isLetter && Double.random(in: 0..<1) < typoRate {
                    let low = Character(String(ch).lowercased())
                    let pool = Array(qwerty[low] ?? "etaoin")
                    let wrong = pool.randomElement() ?? "e"
                    let wrongChar: Character = ch.isUppercase ? Character(String(wrong).uppercased()) : wrong
                    let overshoot = min(chars.count - i - 1, Double.random(in: 0..<1) < 0.45 ? 0 : (Double.random(in: 0..<1) < 0.7 ? 1 : 2))
                    sendOne(wrongChar, UInt32.random(in: 20_000...40_000))
                    try sleepChecked(Int(baseMs * Double.random(in: 0.7...1.2)), abortOnEscape: abortOnEsc)
                    if overshoot > 0 {
                        for k in 1...overshoot {
                            sendOne(chars[i + k], UInt32.random(in: 18_000...38_000))
                            try sleepChecked(Int(baseMs * Double.random(in: 0.65...1.15)), abortOnEscape: abortOnEsc)
                        }
                    }
                    try sleepChecked(Int.random(in: 160...420), abortOnEscape: abortOnEsc)
                    for _ in 0...overshoot {
                        postKey(51, down: true); usleep(25_000); postKey(51, down: false)
                        try sleepChecked(Int.random(in: 55...130), abortOnEscape: abortOnEsc)
                    }
                    try sleepChecked(Int.random(in: 90...230), abortOnEscape: abortOnEsc)
                }
                let tChar = Date()
                let maxHoldUs = UInt32(max(12_000, min(42_000, Int(baseMs * 350.0))))
                sendOne(ch, human ? UInt32.random(in: min(16_000, maxHoldUs)...maxHoldUs) : 0)
                if human {
                    var targetGap = baseMs * burstMult * (0.65 + (Double.random(in: 0...1) + Double.random(in: 0...1)) * 0.35)
                    let next: Character? = i + 1 < chars.count ? chars[i + 1] : nil
                    if (ch == "." || ch == "!" || ch == "?") && (next == " " || next == "\n" || next == nil) {
                        targetGap += Double.random(in: 0..<1) < 0.25 ? Double.random(in: 2200...4400) : Double.random(in: 550...2050)
                    } else if ch == "," || ch == ";" || ch == ":" {
                        targetGap += Double.random(in: 180...540)
                    } else if ch == "\n" {
                        targetGap += next == "\n" ? Double.random(in: 150...400) : Double.random(in: 1400...3800)
                    } else if ch == " " && Double.random(in: 0..<1) < 0.05 {
                        targetGap += Double.random(in: 450...1350)
                    }
                    let sleepMs = Int(round(targetGap - Date().timeIntervalSince(tChar) * 1000.0))
                    if sleepMs > 0 { try sleepChecked(sleepMs, abortOnEscape: abortOnEsc) }
                } else {
                    usleep(4_000)
                }
            }
        case "key":
            let keys = parseKeys(a)
            let flags = flagsForKeys(keys)
            for k in keys {
                if let code = KEY_CODES[k] { postKey(code, down: true, flags: flags); heldCodes.append(code) }
            }
            usleep(30_000)
            for code in heldCodes.reversed() { postKey(code, down: false, flags: flags) }
            heldCodes.removeAll()
        case "hold_key":
            let keys = parseKeys(a)
            let dur = max(40, min(8000, (a["duration_ms"] as? NSNumber)?.intValue ?? 500))
            let flags = flagsForKeys(keys)
            for k in keys {
                if let code = KEY_CODES[k] { postKey(code, down: true, flags: flags); heldCodes.append(code) }
            }
            try sleepChecked(dur, abortOnEscape: abortOnEsc)
            for code in heldCodes.reversed() { postKey(code, down: false, flags: flags) }
            heldCodes.removeAll()
        case "hold_mouse":
            let btnStr = ((a["button"] as? String) ?? "left").lowercased()
            let dur = max(40, min(8000, (a["duration_ms"] as? NSNumber)?.intValue ?? 500))
            let pos = CGEvent(source: nil)?.location ?? CGPoint(x: 400, y: 400)
            let btn: CGMouseButton = btnStr == "right" ? .right : .left
            let downT: CGEventType = btnStr == "right" ? .rightMouseDown : .leftMouseDown
            let upT: CGEventType = btnStr == "right" ? .rightMouseUp : .leftMouseUp
            postMouse(downT, x: Int(pos.x), y: Int(pos.y), button: btn)
            heldBtn = (upT, btn)
            try sleepChecked(dur, abortOnEscape: abortOnEsc)
            postMouse(upT, x: Int(pos.x), y: Int(pos.y), button: btn)
            heldBtn = nil
        case "move_relative":
            let dx = (a["dx"] as? NSNumber)?.intValue ?? 0
            let dy = (a["dy"] as? NSNumber)?.intValue ?? 0
            let steps = max(1, min(30, (a["steps"] as? NSNumber)?.intValue ?? 8))
            var cur = CGEvent(source: nil)?.location ?? CGPoint(x: 400, y: 400)
            var sentX = 0, sentY = 0
            for i in 1...steps {
                let tx = Int(round(Double(dx) * Double(i) / Double(steps)))
                let ty = Int(round(Double(dy) * Double(i) / Double(steps)))
                let ddx = tx - sentX, ddy = ty - sentY
                sentX = tx; sentY = ty
                cur.x += Double(ddx); cur.y += Double(ddy)
                if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: cur, mouseButton: .left) {
                    ev.setIntegerValueField(.mouseEventDeltaX, value: Int64(ddx))
                    ev.setIntegerValueField(.mouseEventDeltaY, value: Int64(ddy))
                    ev.post(tap: .cghidEventTap)
                }
                if i < steps { try sleepChecked(10, abortOnEscape: abortOnEsc) }
            }
        case "jump_place":
            let count = max(1, min(12, (a["count"] as? NSNumber)?.intValue ?? 1))
            let pos = CGEvent(source: nil)?.location ?? CGPoint(x: 400, y: 400)
            for i in 0..<count {
                postKey(49, down: true); heldCodes.append(49)
                try sleepChecked(115, abortOnEscape: abortOnEsc)
                postMouse(.rightMouseDown, x: Int(pos.x), y: Int(pos.y), button: .right)
                heldBtn = (.rightMouseUp, .right)
                try sleepChecked(55, abortOnEscape: abortOnEsc)
                postMouse(.rightMouseUp, x: Int(pos.x), y: Int(pos.y), button: .right)
                heldBtn = nil
                try sleepChecked(40, abortOnEscape: abortOnEsc)
                postKey(49, down: false); heldCodes.removeAll()
                if i + 1 < count { try sleepChecked(260, abortOnEscape: abortOnEsc) }
            }
        case "wait":
            try sleepChecked((a["ms"] as? NSNumber)?.intValue ?? 200, abortOnEscape: abortOnEsc)
        case "activate":
            _ = try activateWindow(a)
        case "launch":
            _ = try launchApp(a)
        default:
            throw NSError(domain: "riprod", code: 8, userInfo: [NSLocalizedDescriptionKey: "Unsupported action op: \(op)"])
        }
        results.append(["op": op, "ok": true, "ms": round(Date().timeIntervalSince(t0) * 10000.0) / 10.0])
    }
    return ["steps": results, "elapsed_ms": round(Date().timeIntervalSince(tAll) * 10000.0) / 10.0]
}

writeJSON(["event": "ready", "pid": ProcessInfo.processInfo.processIdentifier, "platform": "darwin"])

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    var reqId: Any = 0
    do {
        guard let data = trimmed.data(using: .utf8),
              let req = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NSError(domain: "riprod", code: 0, userInfo: [NSLocalizedDescriptionKey: "Invalid JSON"])
        }
        reqId = req["id"] ?? 0
        let op = (req["op"] as? String) ?? ""
        let p = (req["params"] as? [String: Any]) ?? [:]
        let result: Any
        switch op {
        case "ping": result = ["pid": ProcessInfo.processInfo.processIdentifier, "ok": true, "platform": "darwin"]
        case "windows": result = listWindows()
        case "capture": result = try captureFrame(p)
        case "activate": result = try activateWindow(p)
        case "launch": result = try launchApp(p)
        case "exec": result = try execBatch(p)
        case "release_all": result = releaseAll()
        case "close":
            writeJSON(["id": reqId, "ok": true, "result": ["closed": true]])
            exit(0)
        default:
            throw NSError(domain: "riprod", code: 9, userInfo: [NSLocalizedDescriptionKey: "Unknown op: \(op)"])
        }
        writeJSON(["id": reqId, "ok": true, "result": result])
    } catch {
        writeJSON(["id": reqId, "ok": false, "error": error.localizedDescription])
    }
}
