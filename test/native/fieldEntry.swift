import Cocoa

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let frame = NSRect(x: 0, y: 0, width: 300, height: 100)
let window = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: false)
let text = NSTextView(frame: frame)
window.contentView = text
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(text)
app.activate(ignoringOtherApps: true)
let mode = CommandLine.arguments[1]
text.string = mode == "empty" ? "" : "hi 🌎!"
let range = mode == "selection" ? NSRange(location: 3, length: 2)
    : NSRange(location: text.string.utf16.count, length: 0)
text.setSelectedRange(range)
app.run()
