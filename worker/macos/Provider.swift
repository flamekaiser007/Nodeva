import AppKit

final class Provider: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private let nodeID = NSTextField()
    private let price = NSTextField()
    private let status = NSTextField(wrappingLabelWithString: "Set up the runtime, then paste the public identity into Share Compute on NODEVA.")
    private let activity = NSProgressIndicator()
    private var buttons: [NSButton] = []
    private var working = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 450),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "NODEVA Provider"
        window.delegate = self

        let title = NSTextField(labelWithString: "Share CPU compute")
        title.font = .systemFont(ofSize: 25, weight: .semibold)
        let subtitle = NSTextField(wrappingLabelWithString: "Run jobs in a dedicated Linux virtual machine. The first setup downloads the runtime.")
        nodeID.placeholderString = "Node ID from Share Compute"
        nodeID.stringValue = UserDefaults.standard.string(forKey: "nodeID") ?? ""
        price.placeholderString = "Hourly price in paise"
        price.stringValue = UserDefaults.standard.string(forKey: "price") ?? ""
        let setup = button("Set up and copy public identity", #selector(prepare))
        let web = button("Open Share Compute", #selector(openDashboard))
        let start = button("Start sharing", #selector(startSharing))
        let stop = button("Stop sharing", #selector(stopSharing))
        let refresh = button("Check status", #selector(checkStatus))
        let actions = NSStackView(views: [start, stop, refresh])
        actions.spacing = 8
        activity.style = .spinning
        activity.controlSize = .small
        activity.isDisplayedWhenStopped = false
        let stack = NSStackView(views: [title, subtitle, setup, web,
            NSTextField(labelWithString: "Node ID"), nodeID,
            NSTextField(labelWithString: "Price (paise/hour)"), price,
            actions, activity, status])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 9
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 22),
            stack.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -24),
            subtitle.widthAnchor.constraint(equalTo: stack.widthAnchor),
            status.widthAnchor.constraint(equalTo: stack.widthAnchor),
            nodeID.widthAnchor.constraint(equalTo: stack.widthAnchor),
            price.widthAnchor.constraint(equalTo: stack.widthAnchor),
        ])
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func button(_ title: String, _ action: Selector) -> NSButton {
        let control = NSButton(title: title, target: self, action: action)
        buttons.append(control)
        return control
    }

    @objc private func openDashboard() {
        NSWorkspace.shared.open(URL(string: "https://nodeva-frontend.onrender.com/discover?view=share")!)
    }

    @objc private func prepare() {
        run(["prepare"], waiting: "Preparing the Linux runtime. The first setup can take several minutes.") { output in
            guard let line = output.split(separator: "\n").last,
                  let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                  object["public_key_hex"] is String else {
                self.status.stringValue = "The runtime did not return a public identity."
                return
            }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(String(line), forType: .string)
            self.status.stringValue = "Public identity copied. Paste it into Share Compute, enroll the machine, then enter its Node ID and hourly price here."
        }
    }

    @objc private func startSharing() {
        let id = nodeID.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let amount = price.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard UUID(uuidString: id) != nil, let paise = Int(amount), paise > 0, paise <= Int(Int32.max) else {
            status.stringValue = "Enter a valid Node ID and a positive hourly price in paise. ₹1 is 100 paise."
            return
        }
        run(["start", id, String(paise)], waiting: "Starting the worker…") { _ in
            UserDefaults.standard.set(id, forKey: "nodeID")
            UserDefaults.standard.set(String(paise), forKey: "price")
            self.status.stringValue = "Worker launched. Check My Machines for its connection and readiness."
        }
    }

    @objc private func stopSharing() {
        let alert = NSAlert()
        alert.messageText = "Stop sharing CPU compute?"
        alert.informativeText = "This stops the worker and ends any jobs still running on this Mac."
        alert.addButton(withTitle: "Keep sharing")
        alert.addButton(withTitle: "Stop sharing")
        alert.beginSheetModal(for: window) { response in
            guard response == .alertSecondButtonReturn else { return }
            self.run(["stop"], waiting: "Stopping the worker and its virtual machine…") { _ in
                self.status.stringValue = "Sharing stopped."
            }
        }
    }

    @objc private func checkStatus() {
        run(["status"], waiting: "Checking the worker…") { output in
            let lines = output.split(separator: "\n")
            self.status.stringValue = lines.first == "active" ? "Worker process running. See My Machines for connection status." : String(lines.last ?? "Worker stopped.")
        }
    }

    private func run(_ args: [String], waiting: String, finished: @escaping (String) -> Void) {
        guard !working, let runtime = Bundle.main.url(forResource: "runtime", withExtension: "sh") else { return }
        working = true
        buttons.forEach { $0.isEnabled = false }
        activity.startAnimation(nil)
        status.stringValue = waiting
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/bash")
            process.arguments = [runtime.path] + args
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe
            let result: (Bool, String)
            do {
                try process.run()
                let output = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                result = (process.terminationStatus == 0, String(decoding: output, as: UTF8.self))
            } catch {
                result = (false, error.localizedDescription)
            }
            DispatchQueue.main.async {
                self.working = false
                self.buttons.forEach { $0.isEnabled = true }
                self.activity.stopAnimation(nil)
                if result.0 {
                    finished(result.1)
                } else {
                    let message = result.1.split(separator: "\n").suffix(3).joined(separator: "\n")
                    let alert = NSAlert()
                    alert.messageText = "NODEVA could not complete the action"
                    alert.informativeText = message.isEmpty ? "Check runtime setup and try again." : message
                    alert.beginSheetModal(for: self.window)
                    self.status.stringValue = "Action failed."
                }
            }
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool { !working }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let provider = Provider()
app.delegate = provider
app.setActivationPolicy(.regular)
app.run()
