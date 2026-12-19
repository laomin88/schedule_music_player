import Foundation
import UniformTypeIdentifiers
import Capacitor

private let fs = FileManager.default
private let mediaLimit: Int64 = 200 * 1024 * 1024

private func mediaDirectory() throws -> URL {
    let root = try fs.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        .appendingPathComponent("imports", isDirectory: true)
    try fs.createDirectory(at: root, withIntermediateDirectories: true)
    return root
}

private func inbox() throws -> URL {
    guard let group = fs.containerURL(forSecurityApplicationGroupIdentifier: "group.com.tingyu.player")
    else { throw CocoaError(.fileNoSuchFile) }
    let folder = group.appendingPathComponent("ShareInbox", isDirectory: true)
    try fs.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
}

private func save(_ source: URL, ext: String) throws -> JSObject {
    let size = try source.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    guard size > 0 && size <= mediaLimit else { throw CocoaError(.fileReadTooLarge) }
    let suffix = ext.range(of: "^[a-zA-Z0-9]{1,8}$", options: .regularExpression) == nil ? "mp4" : ext
    let name = UUID().uuidString + "." + suffix
    let dest = try mediaDirectory().appendingPathComponent(name)
    try fs.copyItem(at: source, to: dest)
    return ["file": name, "bytes": size]
}

// The bridge validates each request against the bundled allowlist independently of JS.
private struct SharePlatform: Decodable {
    let pages: [String]
    let media: [String]
    let gateway: String?
    let referer: String

    static let rules: [SharePlatform] = {
        guard let url = Bundle.main.url(forResource: "share-platforms", withExtension: "json", subdirectory: "public"),
              let data = try? Data(contentsOf: url),
              let platforms = try? JSONDecoder().decode([String: SharePlatform].self, from: data)
        else { return [] }
        return Array(platforms.values)
    }()

    func allows(_ host: String, path: String, isMedia: Bool) -> Bool {
        let domains = isMedia ? media : pages
        if domains.contains(where: { host == $0 || host.hasSuffix("." + $0) }) { return true }
        return isMedia && gateway == host + path
    }
}

// No cookies, persistent HTTP cache or automatic redirects. JS checks each returned Location.
private final class Transfer: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let call: CAPPluginCall
    private let media: Bool
    private let limit: Int64
    private var done = false

    init(_ call: CAPPluginCall, media: Bool) {
        self.call = call
        self.media = media
        limit = media ? mediaLimit : 5 * 1024 * 1024
    }

    func start(_ url: URL, referer: String) -> URLSessionDownloadTask {
        var request = URLRequest(url: url)
        request.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1", forHTTPHeaderField: "User-Agent")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if media {
            request.setValue(referer, forHTTPHeaderField: "Referer")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.timeoutIntervalForRequest = 18
        configuration.timeoutIntervalForResource = media ? 120 : 25
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        let task = session.downloadTask(with: request)
        task.resume()
        session.finishTasksAndInvalidate()
        return task
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        if let url = request.url {
            done = true
            call.resolve(["redirect": url.absoluteString])
        }
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > limit || totalBytesExpectedToWrite > limit { downloadTask.cancel() }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard !done, let http = downloadTask.response as? HTTPURLResponse, http.statusCode == 200,
              downloadTask.countOfBytesReceived <= limit else { return }
        do {
            if media {
                let mime = http.mimeType ?? ""
                guard mime.hasPrefix("video/") || mime.hasPrefix("audio/") || mime == "application/octet-stream" else { return }
                let ext = mime == "application/octet-stream" ? "mp4" : UTType(mimeType: mime)?.preferredFilenameExtension ?? "mp4"
                call.resolve(try save(location, ext: ext))
            } else {
                let data = try Data(contentsOf: location)
                guard data.count <= limit, let html = String(data: data, encoding: .utf8) else { return }
                call.resolve(["html": html])
            }
            done = true
        } catch {
            done = true
            call.reject("保存分享失败，请检查本机可用空间。")
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if !done { call.reject("无法访问公开作品，请检查网络或重新分享。") }
    }
}

@objc(ShareImportPlugin)
public final class ShareImportPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShareImportPlugin"
    public let jsName = "ShareImport"
    public let pluginMethods: [CAPPluginMethod] = ["pending", "ack", "request", "cancel", "adopt", "files", "drop"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private var active: (id: String, task: URLSessionDownloadTask)?

    @objc func cancel(_ call: CAPPluginCall) {
        if let active, active.id == call.getString("id") { active.task.cancel() }
        call.resolve()
    }

    @objc func request(_ call: CAPPluginCall) {
        guard let url = URL(string: call.getString("url") ?? ""), let host = url.host?.lowercased(),
              url.scheme == "https", url.user == nil, url.password == nil, url.port == nil else {
            call.reject("链接无效"); return
        }
        let media = call.getBool("media") ?? false
        guard let platform = SharePlatform.rules.first(where: { $0.allows(host, path: url.path, isMedia: media) }) else {
            call.reject("不支持此分享地址"); return
        }
        let task = Transfer(call, media: media).start(url, referer: platform.referer)
        active = (call.getString("id") ?? "", task)
    }

    @objc func files(_ call: CAPPluginCall) {
        do {
            let root = try mediaDirectory()
            let names = try fs.contentsOfDirectory(atPath: root.path)
            call.resolve(["root": root.absoluteString, "names": names])
        } catch { call.reject("无法读取下载目录") }
    }

    @objc func drop(_ call: CAPPluginCall) {
        guard let name = call.getString("file"),
              name.range(of: "^[A-Fa-f0-9-]{36}[.][a-zA-Z0-9]+$", options: .regularExpression) != nil
        else { call.reject("文件名无效"); return }
        do {
            try fs.removeItem(at: mediaDirectory().appendingPathComponent(name))
            call.resolve()
        } catch { call.reject("无法删除下载") }
    }

    @objc func pending(_ call: CAPPluginCall) {
        do {
            let files = try fs.contentsOfDirectory(at: inbox(), includingPropertiesForKeys: nil)
            let rows = try files.filter { $0.pathExtension == "json" }.map {
                try JSONDecoder().decode([String: String].self, from: Data(contentsOf: $0))
            }.sorted { ($0["time"] ?? "") < ($1["time"] ?? "") }
            call.resolve(["items": rows])
        } catch { call.reject("无法读取分享，请检查 App Group 配置。") }
    }

    @objc func adopt(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), UUID(uuidString: id) != nil else { call.reject("文件无效"); return }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let path = try inbox().appendingPathComponent(id)
                let row = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: path.appendingPathExtension("json")))
                call.resolve(try save(path, ext: row["ext"] ?? "mp4"))
            } catch { call.reject("复制分享文件失败") }
        }
    }

    @objc func ack(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), UUID(uuidString: id) != nil else { call.reject("文件无效"); return }
        do {
            let path = try inbox().appendingPathComponent(id)
            try fs.removeItem(at: path.appendingPathExtension("json"))
            if fs.fileExists(atPath: path.path) { try fs.removeItem(at: path) }
            call.resolve()
        } catch { call.reject("清理分享记录失败") }
    }
}
