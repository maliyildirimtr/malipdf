#!/usr/bin/env node
/**
 * Prepares the Xcode project made by `npx cap add ios` for MaliPDF on iPad & iPhone.
 * Safe to run again: settings already present are left alone.
 *
 * - The MaliPDF folder appears in the Files app ("On My iPad / On My iPhone › MaliPDF").
 * - MaliPDF is offered for PDFs ("Open in MaliPDF").
 * - Universal iPhone + iPad build (`TARGETED_DEVICE_FAMILY = "1,2"`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plistPath = path.join(root, 'ios/App/App/Info.plist');
const projectPath = path.join(root, 'ios/App/App.xcodeproj/project.pbxproj');

if (!fs.existsSync(plistPath) || !fs.existsSync(projectPath)) {
  console.error('ios/ was not found. Run "npx cap add ios" first.');
  process.exit(1);
}

const ENTRIES = {
  UIFileSharingEnabled: '<true/>',
  LSSupportsOpeningDocumentsInPlace: '<false/>',
  ITSAppUsesNonExemptEncryption: '<false/>',
  UIRequiresFullScreen: '<false/>',
  UIStatusBarHidden: '<true/>',
  UIViewControllerBasedStatusBarAppearance: '<true/>',
  NSUbiquitousContainers: `<dict>
		<key>iCloud.com.maliyildirimtr.malipdf</key>
		<dict>
			<key>NSUbiquitousContainerIsDocumentScopePublic</key>
			<true/>
			<key>NSUbiquitousContainerName</key>
			<string>MaliPDF</string>
			<key>NSUbiquitousContainerSupportedFolderLevels</key>
			<string>Any</string>
		</dict>
	</dict>`,
  NSPhotoLibraryUsageDescription: '<string>MaliPDF adds the pictures you choose to your documents.</string>',
  NSCameraUsageDescription: '<string>MaliPDF adds the photos you take to your documents.</string>',
  CFBundleDocumentTypes: `<array>
		<dict>
			<key>CFBundleTypeName</key>
			<string>PDF Document</string>
			<key>CFBundleTypeRole</key>
			<string>Editor</string>
			<key>LSHandlerRank</key>
			<string>Alternate</string>
			<key>LSItemContentTypes</key>
			<array>
				<string>com.adobe.pdf</string>
			</array>
		</dict>
	</array>`,
};

let plist = fs.readFileSync(plistPath, 'utf8');
const added = [];
for (const [key, value] of Object.entries(ENTRIES)) {
  if (plist.includes(`<key>${key}</key>`)) continue;
  const end = plist.lastIndexOf('</dict>');
  plist = `${plist.slice(0, end)}\t<key>${key}</key>\n\t${value}\n${plist.slice(end)}`;
  added.push(key);
}
fs.writeFileSync(plistPath, plist);

let project = fs.readFileSync(projectPath, 'utf8');
let projectChanged = false;
const universalDevices = project.replace(/TARGETED_DEVICE_FAMILY = 2;/g, 'TARGETED_DEVICE_FAMILY = "1,2";');
if (universalDevices !== project) {
  project = universalDevices;
  projectChanged = true;
  added.push('Universal iPhone + iPad');
}

// iCloud Drive entitlement for container iCloud.com.maliyildirimtr.malipdf
const entitlementsPath = path.join(root, 'ios/App/App/App.entitlements');
const entitlementsContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>com.apple.developer.icloud-container-identifiers</key>
\t<array>
\t\t<string>iCloud.com.maliyildirimtr.malipdf</string>
\t</array>
\t<key>com.apple.developer.icloud-services</key>
\t<array>
\t\t<string>CloudDocuments</string>
\t</array>
\t<key>com.apple.developer.ubiquity-container-identifiers</key>
\t<array>
\t\t<string>iCloud.com.maliyildirimtr.malipdf</string>
\t</array>
</dict>
</plist>
`;
if (!fs.existsSync(entitlementsPath) || fs.readFileSync(entitlementsPath, 'utf8') !== entitlementsContent) {
  fs.writeFileSync(entitlementsPath, entitlementsContent);
  added.push('App.entitlements (iCloud Drive)');
}
if (!project.includes('CODE_SIGN_ENTITLEMENTS')) {
  const withEntitlements = project.replace(
    /INFOPLIST_FILE = App\/Info\.plist;/g,
    'CODE_SIGN_ENTITLEMENTS = App/App.entitlements;\n\t\t\t\tINFOPLIST_FILE = App/Info.plist;',
  );
  if (withEntitlements !== project) {
    project = withEntitlements;
    projectChanged = true;
    added.push('CODE_SIGN_ENTITLEMENTS');
  }
}
if (projectChanged) {
  fs.writeFileSync(projectPath, project);
}

// App Store Connect requires PrivacyInfo.xcprivacy declaring Required Reason APIs
// used by WebKit / Capacitor (UserDefaults and file timestamps).
const privacyPath = path.join(root, 'ios/App/App/PrivacyInfo.xcprivacy');
if (!fs.existsSync(privacyPath)) {
  const privacyManifest = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>NSPrivacyTracking</key>
\t<false/>
\t<key>NSPrivacyTrackingDomains</key>
\t<array/>
\t<key>NSPrivacyCollectedDataTypes</key>
\t<array/>
\t<key>NSPrivacyAccessedAPITypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>NSPrivacyAccessedAPIType</key>
\t\t\t<string>NSPrivacyAccessedAPICategoryUserDefaults</string>
\t\t\t<key>NSPrivacyAccessedAPITypeReasons</key>
\t\t\t<array>
\t\t\t\t<string>CA92.1</string>
\t\t\t</array>
\t\t</dict>
\t\t<dict>
\t\t\t<key>NSPrivacyAccessedAPIType</key>
\t\t\t<string>NSPrivacyAccessedAPICategoryFileTimestamp</string>
\t\t\t<key>NSPrivacyAccessedAPITypeReasons</key>
\t\t\t<array>
\t\t\t\t<string>C617.1</string>
\t\t\t</array>
\t\t</dict>
\t</array>
</dict>
</plist>
`;
  fs.writeFileSync(privacyPath, privacyManifest);
  added.push('PrivacyInfo.xcprivacy');
}

// Native Apple Pencil 2nd Gen / Pro support (UIPencilInteraction):
// - Double-tap on the Pencil barrel toggles Pen <-> Eraser
// - Apple Pencil Pro Squeeze (iOS 17.5+) opens the floating Quick Tool Palette
const appDelegatePath = path.join(root, 'ios/App/App/AppDelegate.swift');
if (fs.existsSync(appDelegatePath)) {
  let swift = fs.readFileSync(appDelegatePath, 'utf8');
  const marker = '\n// MARK: - MaliPDF Apple Pencil Double-Tap & Pro Squeeze Bridge';
  if (swift.includes(marker)) {
    swift = swift.slice(0, swift.indexOf(marker));
  }
  if (!swift.includes('MaliPDFPencilHandler')) {
    if (!swift.includes('import WebKit')) {
      swift = swift.replace('import UIKit', 'import UIKit\nimport WebKit');
    }
    const attachCall = '\n        MaliPDFPencilHandler.shared.attachWithRetry(windowProvider: { [weak self] in self?.window })\n        MaliPDFiCloudBridge.shared.attachWithRetry(windowProvider: { [weak self] in self?.window })\n';
    if (swift.includes('func application(_ application: UIApplication, didFinishLaunchingWithOptions')) {
      swift = swift.replace(
        /(\bfunc application\(_ application: UIApplication, didFinishLaunchingWithOptions[\s\S]*?)(return true)/,
        `$1DispatchQueue.main.async {\n            MaliPDFPencilHandler.shared.attachWithRetry(windowProvider: { [weak self] in self?.window })\n            MaliPDFiCloudBridge.shared.attachWithRetry(windowProvider: { [weak self] in self?.window })\n        }\n        $2`,
      );
    }
    if (swift.includes('func applicationDidBecomeActive(_ application: UIApplication) {')) {
      swift = swift.replace(
        'func applicationDidBecomeActive(_ application: UIApplication) {',
        `func applicationDidBecomeActive(_ application: UIApplication) {${attachCall}`,
      );
    }
  }
  {
    const pencilExtension = `

// MARK: - MaliPDF Apple Pencil Double-Tap & Pro Squeeze Bridge

final class MaliPDFPencilHandler: NSObject, UIPencilInteractionDelegate {
    static let shared = MaliPDFPencilHandler()
    private weak var webView: WKWebView?
    private weak var hostWindow: UIWindow?
    private var observingOrientation = false
    private var offsetObservation: NSKeyValueObservation?

    func attachWithRetry(windowProvider: @escaping () -> UIWindow?) {
        let delays: [TimeInterval] = [0.0, 0.25, 0.85, 2.0]
        for delay in delays {
            if delay == 0.0 {
                attach(to: windowProvider())
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    self?.attach(to: windowProvider())
                }
            }
        }
    }

    private func resolveBridgeVC(from window: UIWindow?) -> (UIWindow, CAPBridgeViewController)? {
        if let w = window, let vc = w.rootViewController as? CAPBridgeViewController {
            return (w, vc)
        }
        for scene in UIApplication.shared.connectedScenes {
            guard let ws = scene as? UIWindowScene else { continue }
            for w in ws.windows {
                if let vc = w.rootViewController as? CAPBridgeViewController {
                    return (w, vc)
                }
            }
        }
        return nil
    }

    func attach(to window: UIWindow?) {
        guard let (resolvedWindow, bridgeVC) = resolveBridgeVC(from: window),
              let hostView = bridgeVC.view,
              let wv = bridgeVC.webView else { return }
        self.webView = wv
        self.hostWindow = resolvedWindow

        // Hide the iOS/iPadOS status bar (clock, Wi-Fi, battery) using Capacitor's built-in API.
        bridgeVC.setStatusBarVisible(false)

        // Prevent UIKit text-selection / rotation from scrolling the outer WKWebView
        // up under the top edge / Dynamic Island, without replacing WKWebView's
        // internal UIScrollViewDelegate.
        wv.scrollView.bounces = false
        wv.scrollView.alwaysBounceVertical = false
        wv.scrollView.alwaysBounceHorizontal = false
        wv.scrollView.delaysContentTouches = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        if wv.scrollView.contentOffset != .zero {
            wv.scrollView.contentOffset = .zero
        }
        offsetObservation = wv.scrollView.observe(\\UIScrollView.contentOffset, options: [.new]) { scrollView, _ in
            if scrollView.contentOffset.x != 0 || scrollView.contentOffset.y != 0 {
                scrollView.contentOffset = .zero
            }
        }

        syncSafeAreaInsets()
        if !observingOrientation {
            observingOrientation = true
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleLayoutOrOrientationChange),
                name: UIDevice.orientationDidChangeNotification,
                object: nil
            )
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleLayoutOrOrientationChange),
                name: UIApplication.didBecomeActiveNotification,
                object: nil
            )
        }

        let alreadyAttached = hostView.interactions.contains { $0 is UIPencilInteraction }
        guard !alreadyAttached else { return }
        let interaction = UIPencilInteraction()
        interaction.delegate = self
        hostView.addInteraction(interaction)
    }

    @objc private func handleLayoutOrOrientationChange() {
        syncSafeAreaInsets()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            self?.syncSafeAreaInsets()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.32) { [weak self] in
            self?.syncSafeAreaInsets()
        }
    }

    func syncSafeAreaInsets() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let win = self.hostWindow,
                  let wv = self.webView else { return }
            if wv.scrollView.contentOffset.x != 0 || wv.scrollView.contentOffset.y != 0 {
                wv.scrollView.contentOffset = .zero
            }
            let insets = win.safeAreaInsets
            let js = """
            document.documentElement.style.setProperty('--ios-safe-top', '\\(Int(insets.top.rounded()))px');
            document.documentElement.style.setProperty('--ios-safe-right', '\\(Int(insets.right.rounded()))px');
            document.documentElement.style.setProperty('--ios-safe-bottom', '\\(Int(insets.bottom.rounded()))px');
            document.documentElement.style.setProperty('--ios-safe-left', '\\(Int(insets.left.rounded()))px');
            if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
            """
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func dispatchDoubleTap() {
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('malipdf:pencil-double-tap'))",
                completionHandler: nil
            )
        }
    }

    func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
        dispatchDoubleTap()
    }

    @available(iOS 17.5, *)
    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap) {
        dispatchDoubleTap()
    }

    @available(iOS 17.5, *)
    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze) {
        guard squeeze.phase == .ended else { return }
        let detail: String
        if let loc = squeeze.hoverPose?.location {
            detail = "{ x: \\(Int(loc.x)), y: \\(Int(loc.y)) }"
        } else {
            detail = "{}"
        }
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('malipdf:pencil-squeeze', { detail: \\(detail) }))",
                completionHandler: nil
            )
        }
    }
}

// MARK: - MaliPDF Native iCloud Drive Ubiquity Container Bridge

final class MaliPDFiCloudBridge: NSObject, WKScriptMessageHandler {
    static let shared = MaliPDFiCloudBridge()
    private static let containerId = "iCloud.com.maliyildirimtr.malipdf"
    private weak var webView: WKWebView?
    private weak var attachedController: WKUserContentController?
    private let workQueue = DispatchQueue(label: "com.maliyildirimtr.malipdf.icloud", qos: .userInitiated, attributes: .concurrent)
    private var metadataQuery: NSMetadataQuery?
    private var observingIdentity = false
    private let cacheLock = NSLock()
    private var queryFilesCache: [String: [String: Any]] = [:]
    private var initialGatherDone = false
    private var notifyPending = false

    func attachWithRetry(windowProvider: @escaping () -> UIWindow?) {
        let delays: [TimeInterval] = [0.0, 0.25, 0.85, 2.0]
        for delay in delays {
            if delay == 0.0 {
                attach(to: windowProvider())
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    self?.attach(to: windowProvider())
                }
            }
        }
    }

    private func resolveBridgeVC(from window: UIWindow?) -> CAPBridgeViewController? {
        if let vc = window?.rootViewController as? CAPBridgeViewController {
            return vc
        }
        for scene in UIApplication.shared.connectedScenes {
            guard let ws = scene as? UIWindowScene else { continue }
            for w in ws.windows {
                if let vc = w.rootViewController as? CAPBridgeViewController {
                    return vc
                }
            }
        }
        return nil
    }

    func attach(to window: UIWindow?) {
        guard let bridgeVC = resolveBridgeVC(from: window),
              let wv = bridgeVC.webView else { return }
        self.webView = wv
        let controller = wv.configuration.userContentController
        let newlyAttached = attachedController !== controller
        if newlyAttached {
            controller.removeScriptMessageHandler(forName: "malipdfICloud")
            controller.add(self, name: "malipdfICloud")
            attachedController = controller
        }
        if !observingIdentity {
            observingIdentity = true
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleUbiquityIdentityChanged),
                name: NSNotification.Name.NSUbiquityIdentityDidChange,
                object: nil
            )
        }
        startMetadataQueryIfNeeded()
        if newlyAttached {
            DispatchQueue.main.async {
                wv.evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('malipdf:icloud-bridge-ready'))",
                    completionHandler: nil
                )
            }
        }
    }

    @objc private func handleUbiquityIdentityChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let existing = self.metadataQuery {
                existing.stop()
                NotificationCenter.default.removeObserver(self, name: .NSMetadataQueryDidFinishGathering, object: existing)
                NotificationCenter.default.removeObserver(self, name: .NSMetadataQueryDidUpdate, object: existing)
                self.metadataQuery = nil
            }
            self.cacheLock.lock()
            self.queryFilesCache = [:]
            self.initialGatherDone = false
            self.cacheLock.unlock()
            self.startMetadataQueryIfNeeded()
            self.scheduleWebChangeEvent()
        }
    }

    private func cleanUbiquitousName(_ raw: String) -> String? {
        if raw.hasPrefix(".") && raw.hasSuffix(".icloud") {
            let stripped = String(raw.dropFirst().dropLast(".icloud".count))
            return stripped.isEmpty ? nil : stripped
        }
        if raw.hasPrefix(".") {
            return nil
        }
        return raw.isEmpty ? nil : raw
    }

    private func isInitialGatherDone() -> Bool {
        cacheLock.lock()
        defer { cacheLock.unlock() }
        return initialGatherDone
    }

    private func startMetadataQueryIfNeeded() {
        guard FileManager.default.ubiquityIdentityToken != nil else { return }
        // Apple requires url(forUbiquityContainerIdentifier:) to complete BEFORE
        // starting NSMetadataQuery, otherwise iPhone may report 0 items until restart.
        workQueue.async { [weak self] in
            guard let self = self else { return }
            guard let docs = self.docsDirectory() else { return }
            try? FileManager.default.startDownloadingUbiquitousItem(at: docs)
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if let existing = self.metadataQuery {
                    if !existing.isStarted {
                        existing.start()
                    }
                    return
                }
                let query = NSMetadataQuery()
                query.searchScopes = [NSMetadataQueryUbiquitousDocumentsScope]
                query.predicate = NSPredicate(value: true)
                query.notificationBatchingInterval = 0.25
                NotificationCenter.default.addObserver(
                    self,
                    selector: #selector(self.handleMetadataQueryFinish(_:)),
                    name: .NSMetadataQueryDidFinishGathering,
                    object: query
                )
                NotificationCenter.default.addObserver(
                    self,
                    selector: #selector(self.handleMetadataQueryUpdate(_:)),
                    name: .NSMetadataQueryDidUpdate,
                    object: query
                )
                self.metadataQuery = query
                query.start()
            }
        }
    }

    @objc private func handleMetadataQueryFinish(_ notification: Notification) {
        cacheLock.lock()
        initialGatherDone = true
        cacheLock.unlock()
        handleMetadataQueryUpdate(notification)
    }

    @objc private func handleMetadataQueryUpdate(_ notification: Notification) {
        guard let query = metadataQuery else { return }
        query.disableUpdates()
        var fresh: [String: [String: Any]] = [:]
        var jsonToDownload: [URL] = []
        var pdfToDownload: [URL] = []
        let count = query.resultCount
        for idx in 0..<count {
            guard let item = query.result(at: idx) as? NSMetadataItem else { continue }
            let rawName = (item.value(forAttribute: NSMetadataItemFSNameKey) as? String)
                ?? (item.value(forAttribute: NSMetadataItemURLKey) as? URL)?.lastPathComponent
                ?? ""
            guard let cleanName = cleanUbiquitousName(rawName) else { continue }
            let size = (item.value(forAttribute: NSMetadataItemFSSizeKey) as? NSNumber)?.intValue ?? 0
            let date = (item.value(forAttribute: NSMetadataItemFSContentChangeDateKey) as? Date) ?? Date()
            let mtime = Int(date.timeIntervalSince1970 * 1000)
            fresh[cleanName] = ["name": cleanName, "size": size, "updatedAt": mtime]

            let dlStatus = item.value(forAttribute: NSMetadataUbiquitousItemDownloadingStatusKey) as? String
            if dlStatus != NSMetadataUbiquitousItemDownloadingStatusCurrent,
               let itemURL = item.value(forAttribute: NSMetadataItemURLKey) as? URL {
                let lower = cleanName.lowercased()
                if lower.hasSuffix(".json") {
                    jsonToDownload.append(itemURL)
                } else if lower.hasSuffix(".pdf") {
                    pdfToDownload.append(itemURL)
                }
            }
        }
        query.enableUpdates()

        // Download JSON manifests first so iPhone sees folders & document list immediately.
        if !jsonToDownload.isEmpty || !pdfToDownload.isEmpty {
            workQueue.async {
                for u in jsonToDownload {
                    try? FileManager.default.startDownloadingUbiquitousItem(at: u)
                }
                for u in pdfToDownload {
                    try? FileManager.default.startDownloadingUbiquitousItem(at: u)
                }
            }
        }

        cacheLock.lock()
        queryFilesCache = fresh
        cacheLock.unlock()

        scheduleWebChangeEvent()
    }

    private func scheduleWebChangeEvent() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, !self.notifyPending else { return }
            self.notifyPending = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self = self else { return }
                self.notifyPending = false
                self.webView?.evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('malipdf:icloud-changed'))",
                    completionHandler: nil
                )
            }
        }
    }

    private func isKnownInMetadataQuery(_ name: String) -> Bool {
        cacheLock.lock()
        defer { cacheLock.unlock() }
        return queryFilesCache[name] != nil
    }

    private func snapshotQueryFiles() -> [String: [String: Any]] {
        cacheLock.lock()
        defer { cacheLock.unlock() }
        return queryFilesCache
    }

    private func docsDirectory() -> URL? {
        let root = FileManager.default.url(forUbiquityContainerIdentifier: Self.containerId)
            ?? FileManager.default.url(forUbiquityContainerIdentifier: nil)
        guard let root = root else {
            return nil
        }
        let docs = root.appendingPathComponent("Documents", isDirectory: true)
        if !FileManager.default.fileExists(atPath: docs.path) {
            try? FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        }
        return docs
    }

    private func scanDiskEntries(in docs: URL, mergedByName: inout [String: [String: Any]]) throws {
        var coordError: NSError?
        var dirError: Error?
        var listed: [URL] = []
        NSFileCoordinator().coordinate(readingItemAt: docs, options: .withoutChanges, error: &coordError) { url in
            do {
                listed = try FileManager.default.contentsOfDirectory(
                    at: url,
                    includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey, .ubiquitousItemDownloadingStatusKey],
                    options: []
                )
            } catch {
                dirError = error
            }
        }
        if let err = dirError {
            throw err
        }
        for url in listed {
            guard let fileName = self.cleanUbiquitousName(url.lastPathComponent) else { continue }
            let vals = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .ubiquitousItemDownloadingStatusKey])
            if vals?.ubiquitousItemDownloadingStatus != .current {
                let targetURL = docs.appendingPathComponent(fileName)
                try? FileManager.default.startDownloadingUbiquitousItem(at: targetURL)
            }
            let size = vals?.fileSize ?? (mergedByName[fileName]?["size"] as? Int ?? 0)
            let mtime = vals?.contentModificationDate != nil
                ? Int((vals!.contentModificationDate!.timeIntervalSince1970) * 1000)
                : (mergedByName[fileName]?["updatedAt"] as? Int ?? Int(Date().timeIntervalSince1970 * 1000))
            mergedByName[fileName] = ["name": fileName, "size": size, "updatedAt": mtime]
        }
    }

    private func safeFileURL(in docs: URL, name: String) -> URL? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("/"),
              !trimmed.contains("\\\\"),
              trimmed != ".",
              trimmed != ".." else { return nil }
        return docs.appendingPathComponent(trimmed)
    }

    private func reply(id: String, payload: [String: Any]) {
        var msg = payload
        msg["id"] = id
        guard let jsonData = try? JSONSerialization.data(withJSONObject: msg, options: []),
              let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(
                "window.__malipdfICloudResolve && window.__malipdfICloudResolve(\\(jsonStr))",
                completionHandler: nil
            )
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let op = body["op"] as? String else { return }

        workQueue.async { [weak self] in
            guard let self = self else { return }
            let hasToken = FileManager.default.ubiquityIdentityToken != nil
            let docs = self.docsDirectory()

            if op == "status" {
                if docs != nil {
                    self.startMetadataQueryIfNeeded()
                }
                let diskCount: Int = {
                    guard let d = docs,
                          let items = try? FileManager.default.contentsOfDirectory(at: d, includingPropertiesForKeys: nil, options: []) else {
                        return 0
                    }
                    return items.compactMap { self.cleanUbiquitousName($0.lastPathComponent) }.count
                }()
                let queryCount = self.snapshotQueryFiles().count
                let reason: String
                if !hasToken {
                    reason = "no_identity_token"
                } else if docs == nil {
                    reason = "container_disabled"
                } else {
                    reason = "ok"
                }
                self.reply(id: id, payload: [
                    "ok": true,
                    "available": docs != nil,
                    "hasIdentityToken": hasToken,
                    "diskCount": diskCount,
                    "queryCount": queryCount,
                    "gatherDone": self.isInitialGatherDone(),
                    "reason": reason
                ])
                return
            }

            guard let docs = docs else {
                let errMsg = !hasToken
                    ? "iCloud Drive is turned off on this device. Enable iCloud Drive in Settings › Apple Account › iCloud."
                    : "MaliPDF iCloud Drive permission is turned off. Enable MaliPDF under Settings › Apple Account › iCloud › Drive › Apps Syncing to iCloud Drive."
                self.reply(id: id, payload: ["ok": false, "error": errMsg])
                return
            }

            switch op {
            case "list":
                self.startMetadataQueryIfNeeded()
                var mergedByName = self.snapshotQueryFiles()
                do {
                    try self.scanDiskEntries(in: docs, mergedByName: &mergedByName)
                } catch {
                    if !mergedByName.isEmpty {
                        self.reply(id: id, payload: ["ok": true, "files": Array(mergedByName.values)])
                    } else {
                        self.reply(id: id, payload: ["ok": false, "error": error.localizedDescription])
                    }
                    return
                }
                // On cold start on iPhone, wait briefly for NSMetadataQuery's initial gather
                // before declaring the iCloud Drive folder empty!
                if mergedByName.isEmpty && !self.isInitialGatherDone() {
                    try? FileManager.default.startDownloadingUbiquitousItem(at: docs)
                    for _ in 0..<20 {
                        Thread.sleep(forTimeInterval: 0.15)
                        let freshQuery = self.snapshotQueryFiles()
                        if !freshQuery.isEmpty || self.isInitialGatherDone() {
                            for (k, v) in freshQuery { mergedByName[k] = v }
                            break
                        }
                    }
                    try? self.scanDiskEntries(in: docs, mergedByName: &mergedByName)
                }
                self.reply(id: id, payload: ["ok": true, "files": Array(mergedByName.values)])

            case "read":
                guard let name = body["name"] as? String,
                      var fileURL = self.safeFileURL(in: docs, name: name) else {
                    self.reply(id: id, payload: ["ok": false, "error": "Invalid file name."])
                    return
                }
                let fm = FileManager.default
                let placeholder = docs.appendingPathComponent("." + name + ".icloud")
                let existsLocally = fm.fileExists(atPath: fileURL.path)
                let isPlaceholderPresent = fm.fileExists(atPath: placeholder.path)
                let knownInQuery = self.isKnownInMetadataQuery(name)

                if !existsLocally && !isPlaceholderPresent && !knownInQuery {
                    self.reply(id: id, payload: ["ok": true, "data": NSNull()])
                    return
                }

                // Kick off background fetch AND run NSFileCoordinator(readingItemAt:) directly on fileURL:
                // On iPhone (especially over cellular or power-saving mode), NSFileCoordinator is what
                // promotes bird's download to immediate user-initiated priority even when only a .icloud
                // placeholder exists on disk!
                try? fm.startDownloadingUbiquitousItem(at: fileURL)
                if isPlaceholderPresent {
                    try? fm.startDownloadingUbiquitousItem(at: placeholder)
                }

                let initialVals = try? fileURL.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
                if isPlaceholderPresent || (initialVals?.ubiquitousItemDownloadingStatus != nil && initialVals?.ubiquitousItemDownloadingStatus != .current) {
                    for _ in 0..<50 {
                        fileURL.removeCachedResourceValue(forKey: .ubiquitousItemDownloadingStatusKey)
                        let vals = try? fileURL.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
                        if fm.fileExists(atPath: fileURL.path) && vals?.ubiquitousItemDownloadingStatus == .current {
                            break
                        }
                        Thread.sleep(forTimeInterval: 0.15)
                    }
                }

                // Auto-resolve any NSFileVersion conflicts on JSON manifests so iCloud never stalls
                if name.lowercased().hasSuffix(".json"),
                   let conflicts = NSFileVersion.unresolvedConflictVersionsOfItem(at: fileURL),
                   !conflicts.isEmpty {
                    for c in conflicts { c.isResolved = true }
                    try? NSFileVersion.removeOtherVersionsOfItem(at: fileURL)
                }

                var coordError: NSError?
                var fileData: Data?
                NSFileCoordinator().coordinate(readingItemAt: fileURL, options: [], error: &coordError) { url in
                    fileData = try? Data(contentsOf: url)
                }
                if fileData == nil && (fm.fileExists(atPath: placeholder.path) || knownInQuery) {
                    Thread.sleep(forTimeInterval: 0.5)
                    NSFileCoordinator().coordinate(readingItemAt: fileURL, options: [], error: &coordError) { url in
                        fileData = try? Data(contentsOf: url)
                    }
                }
                if let data = fileData {
                    self.reply(id: id, payload: ["ok": true, "data": data.base64EncodedString()])
                } else if !fm.fileExists(atPath: fileURL.path) && !fm.fileExists(atPath: placeholder.path) {
                    self.reply(id: id, payload: ["ok": true, "data": NSNull()])
                } else {
                    self.reply(id: id, payload: ["ok": false, "error": coordError?.localizedDescription ?? "iCloud is still downloading \\(name). Try again in a moment."])
                }

            case "write":
                guard let name = body["name"] as? String,
                      let base64 = body["data"] as? String,
                      let data = Data(base64Encoded: base64),
                      let fileURL = self.safeFileURL(in: docs, name: name) else {
                    self.reply(id: id, payload: ["ok": false, "error": "Invalid write payload."])
                    return
                }
                var coordError: NSError?
                var writeError: Error?
                NSFileCoordinator().coordinate(writingItemAt: fileURL, options: .forReplacing, error: &coordError) { url in
                    do {
                        try data.write(to: url, options: .atomic)
                    } catch {
                        writeError = error
                    }
                }
                if let err = writeError ?? coordError {
                    self.reply(id: id, payload: ["ok": false, "error": err.localizedDescription])
                } else {
                    self.cacheLock.lock()
                    self.queryFilesCache[name] = [
                        "name": name,
                        "size": data.count,
                        "updatedAt": Int(Date().timeIntervalSince1970 * 1000)
                    ]
                    self.cacheLock.unlock()
                    self.reply(id: id, payload: ["ok": true])
                }

            case "delete":
                guard let name = body["name"] as? String,
                      let fileURL = self.safeFileURL(in: docs, name: name) else {
                    self.reply(id: id, payload: ["ok": false, "error": "Invalid file name."])
                    return
                }
                let fm = FileManager.default
                var coordError: NSError?
                NSFileCoordinator().coordinate(writingItemAt: fileURL, options: .forDeleting, error: &coordError) { url in
                    try? fm.removeItem(at: url)
                }
                let placeholder = docs.appendingPathComponent("." + name + ".icloud")
                if fm.fileExists(atPath: placeholder.path) {
                    try? fm.removeItem(at: placeholder)
                }
                self.cacheLock.lock()
                self.queryFilesCache.removeValue(forKey: name)
                self.cacheLock.unlock()
                self.reply(id: id, payload: ["ok": true])

            default:
                self.reply(id: id, payload: ["ok": false, "error": "Unknown op"])
            }
        }
    }
}
`;
    swift += pencilExtension;
    fs.writeFileSync(appDelegatePath, swift);
    added.push('UIPencilInteraction & iCloud NSMetadataQuery Bridge');
  }
}

console.log(added.length ? `Updated: ${added.join(', ')}` : 'Already set up.');
