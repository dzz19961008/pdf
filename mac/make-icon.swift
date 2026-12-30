import Cocoa

// 生成 1024x1024 极简蓝白图标 PNG，供 iconutil 转换为 macOS AppIcon.icns
let outPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon_1024.png"
let size = NSSize(width: 1024, height: 1024)

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: 1024,
    pixelsHigh: 1024,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    exit(1)
}

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

// 圆角渐变底色
let bgRect = NSRect(x: 64, y: 64, width: 896, height: 896)
let bgPath = NSBezierPath(roundedRect: bgRect, xRadius: 210, yRadius: 210)
let gradient = NSGradient(
    starting: NSColor(srgbRed: 0.16, green: 0.44, blue: 0.98, alpha: 1.0),
    ending: NSColor(srgbRed: 0.08, green: 0.28, blue: 0.78, alpha: 1.0)
)
gradient?.draw(in: bgPath, angle: -45)

// 居中极简白色文档卡片
let docRect = NSRect(x: 270, y: 230, width: 390, height: 520)
let docPath = NSBezierPath(roundedRect: docRect, xRadius: 46, yRadius: 46)
NSColor(white: 1.0, alpha: 0.96).setFill()
docPath.fill()

// 文档内文字线条
NSColor(srgbRed: 0.20, green: 0.48, blue: 0.96, alpha: 0.85).setFill()
NSBezierPath(roundedRect: NSRect(x: 330, y: 600, width: 220, height: 34), xRadius: 17, yRadius: 17).fill()
NSColor(srgbRed: 0.55, green: 0.68, blue: 0.90, alpha: 0.75).setFill()
NSBezierPath(roundedRect: NSRect(x: 330, y: 520, width: 265, height: 28), xRadius: 14, yRadius: 14).fill()
NSBezierPath(roundedRect: NSRect(x: 330, y: 452, width: 240, height: 28), xRadius: 14, yRadius: 14).fill()
NSBezierPath(roundedRect: NSRect(x: 330, y: 384, width: 185, height: 28), xRadius: 14, yRadius: 14).fill()

// 右下角青色音波圆形播放徽章
let badgeRect = NSRect(x: 540, y: 190, width: 270, height: 270)
let badgePath = NSBezierPath(ovalIn: badgeRect)
NSColor(srgbRed: 0.14, green: 0.78, blue: 0.98, alpha: 1.0).setFill()
badgePath.fill()

// 播放三角形
let tri = NSBezierPath()
tri.move(to: NSPoint(x: 642, y: 384))
tri.line(to: NSPoint(x: 642, y: 266))
tri.line(to: NSPoint(x: 744, y: 325))
tri.close()
NSColor.white.setFill()
tri.fill()

NSGraphicsContext.restoreGraphicsState()

if let pngData = rep.representation(using: .png, properties: [:]) {
    try pngData.write(to: URL(fileURLWithPath: outPath))
}
