import Cocoa
import Foundation

// ============================================================================
// macOS 原生酷狗同款透明桌面悬浮字幕（AppKit NSPanel）
// 协议与 Windows WPF 版完全一致：
//   stdin  每行一条 UTF-8 JSON：{"cmd":"update","current":"...","next":"...","meta":"..."} / {"cmd":"close"} / {"cmd":"unlock"}
//   stdout 每行一条 UTF-8 JSON：{"event":"ready"} / {"event":"updated",...} / {"event":"closed"}
// ============================================================================

struct SubtitleTheme {
    let name: String
    let curColor: NSColor
    let nextColor: NSColor
    let idleBg: NSColor
    let hoverBg: NSColor
}

func colorHex(_ hex: UInt32, alpha: CGFloat = 1.0) -> NSColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func writeStdoutLine(_ text: String) {
    if let data = (text + "\n").data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
}

func writeEventJSON(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        writeStdoutLine(str)
    }
}

final class SubtitlePanel: NSPanel {
    override var canBecomeKey: Bool { return false }
    override var canBecomeMain: Bool { return false }
}

final class HoverCardView: NSView {
    var onHoverChanged: ((Bool) -> Void)?
    private var trackingArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }
}

final class SubtitleController: NSObject, NSApplicationDelegate {
    private let themes: [SubtitleTheme] = [
        SubtitleTheme(name: "酷狗冰蓝", curColor: colorHex(0x6CE5FF), nextColor: colorHex(0x2AA8FF), idleBg: .clear, hoverBg: colorHex(0x141820, alpha: 0.72)),
        SubtitleTheme(name: "极简纯白", curColor: .white, nextColor: colorHex(0xD4DCE8), idleBg: .clear, hoverBg: colorHex(0x141820, alpha: 0.72)),
        SubtitleTheme(name: "护眼暖黄", curColor: colorHex(0xFFE58F), nextColor: colorHex(0xE8C468), idleBg: .clear, hoverBg: colorHex(0x1C1914, alpha: 0.72)),
        SubtitleTheme(name: "暗色底框", curColor: .white, nextColor: colorHex(0xA5B4CC), idleBg: colorHex(0x161A22, alpha: 0.82), hoverBg: colorHex(0x161A22, alpha: 0.92))
    ]

    private var themeIdx = 0
    private var fontSize: CGFloat = 28
    private var isHovered = false
    private var isLocked = false

    private var panel: SubtitlePanel!
    private var cardView: HoverCardView!
    private var topBar: NSStackView!
    private var metaLabel: NSTextField!
    private var curLabel: NSTextField!
    private var nextLabel: NSTextField!

    private var currentRawText = "准备就绪，开始朗读后将在此同步显示桌面字幕"
    private var nextRawText = ""

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        buildWindow()
        applyTheme()
        renderTexts()
        panel.orderFrontRegardless()
        writeEventJSON(["event": "ready"])
        startStdinLoop()
    }

    private func makeMiniButton(_ title: String, action: Selector, tooltip: String) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.backgroundColor = NSColor(white: 0.0, alpha: 0.36).cgColor
        btn.layer?.cornerRadius = 5
        btn.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        btn.contentTintColor = .white
        btn.attributedTitle = NSAttributedString(
            string: title,
            attributes: [
                .foregroundColor: NSColor.white,
                .font: NSFont.systemFont(ofSize: 11.5, weight: .medium)
            ]
        )
        btn.toolTip = tooltip
        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(greaterThanOrEqualToConstant: 26),
            btn.heightAnchor.constraint(equalToConstant: 22)
        ])
        return btn
    }

    private func buildWindow() {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let width: CGFloat = min(860, screenFrame.width - 40)
        let height: CGFloat = 158
        let x = screenFrame.origin.x + (screenFrame.width - width) / 2.0
        let y = screenFrame.origin.y + 42

        panel = SubtitlePanel(
            contentRect: NSRect(x: x, y: y, width: width, height: height),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false

        cardView = HoverCardView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        cardView.wantsLayer = true
        cardView.layer?.cornerRadius = 14
        cardView.layer?.borderWidth = 1
        cardView.onHoverChanged = { [weak self] hovering in
            guard let self = self, !self.isLocked else { return }
            self.isHovered = hovering
            self.topBar.isHidden = !hovering
            self.applyTheme()
        }

        // Top control bar (visible on hover)
        metaLabel = NSTextField(labelWithString: "文档语音朗读 · 按住拖动")
        metaLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        metaLabel.textColor = colorHex(0xDDE6F5)
        metaLabel.lineBreakMode = .byTruncatingTail
        metaLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let btnDown = makeMiniButton("A-", action: #selector(fontDown), tooltip: "缩小字号")
        let btnUp = makeMiniButton("A+", action: #selector(fontUp), tooltip: "放大字号")
        let btnColor = makeMiniButton("色", action: #selector(cycleColor), tooltip: "切换字幕配色")
        let btnLock = makeMiniButton("锁", action: #selector(lockClickThrough), tooltip: "锁定鼠标穿透（再点主界面字幕按钮解锁）")
        let btnClose = makeMiniButton("✕", action: #selector(closeOverlay), tooltip: "关闭悬浮字幕")

        topBar = NSStackView(views: [metaLabel, spacer, btnDown, btnUp, btnColor, btnLock, btnClose])
        topBar.orientation = .horizontal
        topBar.alignment = .centerY
        topBar.spacing = 4
        topBar.isHidden = true
        topBar.translatesAutoresizingMaskIntoConstraints = false

        curLabel = NSTextField(wrappingLabelWithString: "")
        curLabel.isEditable = false
        curLabel.isSelectable = false
        curLabel.drawsBackground = false
        curLabel.isBezeled = false
        curLabel.maximumNumberOfLines = 2
        curLabel.lineBreakMode = .byTruncatingTail
        curLabel.translatesAutoresizingMaskIntoConstraints = false

        nextLabel = NSTextField(wrappingLabelWithString: "")
        nextLabel.isEditable = false
        nextLabel.isSelectable = false
        nextLabel.drawsBackground = false
        nextLabel.isBezeled = false
        nextLabel.maximumNumberOfLines = 2
        nextLabel.lineBreakMode = .byTruncatingTail
        nextLabel.isHidden = true
        nextLabel.translatesAutoresizingMaskIntoConstraints = false

        let mainStack = NSStackView(views: [topBar, curLabel, nextLabel])
        mainStack.orientation = .vertical
        mainStack.alignment = .leading
        mainStack.spacing = 6
        mainStack.translatesAutoresizingMaskIntoConstraints = false

        cardView.addSubview(mainStack)
        NSLayoutConstraint.activate([
            mainStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 20),
            mainStack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -20),
            mainStack.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 10),
            mainStack.bottomAnchor.constraint(lessThanOrEqualTo: cardView.bottomAnchor, constant: -10),
            topBar.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            curLabel.widthAnchor.constraint(equalTo: mainStack.widthAnchor),
            nextLabel.widthAnchor.constraint(equalTo: mainStack.widthAnchor)
        ])

        panel.contentView = cardView
    }

    private func makeShadow(blur: CGFloat) -> NSShadow {
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(white: 0.0, alpha: 0.96)
        shadow.shadowOffset = NSSize(width: 1.5, height: -1.5)
        shadow.shadowBlurRadius = blur
        return shadow
    }

    private func renderTexts() {
        let theme = themes[themeIdx]

        let curPara = NSMutableParagraphStyle()
        curPara.alignment = .left
        curPara.lineBreakMode = .byTruncatingTail
        curPara.lineSpacing = 3
        let curAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.boldSystemFont(ofSize: fontSize),
            .foregroundColor: theme.curColor,
            .shadow: makeShadow(blur: 5.5),
            .paragraphStyle: curPara
        ]
        curLabel.attributedStringValue = NSAttributedString(string: currentRawText, attributes: curAttrs)

        let trimmedNext = nextRawText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedNext.isEmpty {
            nextLabel.isHidden = true
            nextLabel.stringValue = ""
        } else {
            let nextPara = NSMutableParagraphStyle()
            nextPara.alignment = .right
            nextPara.lineBreakMode = .byTruncatingTail
            let nextAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: max(13, fontSize - 7), weight: .semibold),
                .foregroundColor: theme.nextColor,
                .shadow: makeShadow(blur: 4.5),
                .paragraphStyle: nextPara
            ]
            nextLabel.attributedStringValue = NSAttributedString(string: trimmedNext, attributes: nextAttrs)
            nextLabel.isHidden = false
        }
    }

    private func applyTheme() {
        let theme = themes[themeIdx]
        let bg = (isHovered && !isLocked) ? theme.hoverBg : theme.idleBg
        cardView.layer?.backgroundColor = bg.cgColor
        cardView.layer?.borderColor = (isHovered && !isLocked)
            ? NSColor(white: 1.0, alpha: 0.25).cgColor
            : NSColor.clear.cgColor
        renderTexts()
    }

    private func setClickThrough(_ locked: Bool) {
        isLocked = locked
        panel.ignoresMouseEvents = locked
        if locked {
            isHovered = false
            topBar.isHidden = true
            applyTheme()
        }
    }

    @objc private func fontDown() {
        fontSize = max(16, fontSize - 2)
        renderTexts()
    }

    @objc private func fontUp() {
        fontSize = min(44, fontSize + 2)
        renderTexts()
    }

    @objc private func cycleColor() {
        themeIdx = (themeIdx + 1) % themes.count
        applyTheme()
    }

    @objc private func lockClickThrough() {
        setClickThrough(true)
    }

    @objc private func closeOverlay() {
        writeEventJSON(["event": "closed"])
        NSApp.terminate(nil)
    }

    private func startStdinLoop() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var buffer = Data()
            let handle = FileHandle.standardInput
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty {
                    DispatchQueue.main.async { NSApp.terminate(nil) }
                    return
                }
                buffer.append(chunk)
                while let nlIndex = buffer.firstIndex(of: 0x0A) {
                    let lineData = buffer.subdata(in: 0..<nlIndex)
                    buffer.removeSubrange(0...nlIndex)
                    guard let lineStr = String(data: lineData, encoding: .utf8)?
                            .trimmingCharacters(in: .whitespacesAndNewlines),
                          !lineStr.isEmpty,
                          let jsonData = lineStr.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
                          let cmd = obj["cmd"] as? String else {
                        continue
                    }

                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        if cmd == "close" {
                            NSApp.terminate(nil)
                        } else if cmd == "unlock" {
                            self.setClickThrough(false)
                        } else if cmd == "update" {
                            if let cur = obj["current"] as? String, !cur.isEmpty {
                                self.currentRawText = cur
                            }
                            self.nextRawText = (obj["next"] as? String) ?? ""
                            if let meta = obj["meta"] as? String, !meta.isEmpty {
                                self.metaLabel.stringValue = meta
                            }
                            self.renderTexts()
                            writeEventJSON([
                                "event": "updated",
                                "current": self.currentRawText,
                                "next": self.nextRawText,
                                "meta": self.metaLabel.stringValue
                            ])
                        }
                    }
                }
            }
        }
    }
}

let app = NSApplication.shared
let controller = SubtitleController()
app.delegate = controller
app.run()
