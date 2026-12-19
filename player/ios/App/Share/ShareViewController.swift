import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    private let message = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        message.text = "正在接收分享…"
        message.numberOfLines = 0
        message.textAlignment = .center
        message.frame = view.bounds.insetBy(dx: 24, dy: 0)
        message.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(message)

        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.tingyu.player")
        else { finish("无法访问听屿的共享空间。"); return }
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        let id = UUID().uuidString
        let folder = container.appendingPathComponent("ShareInbox", isDirectory: true)
        let data = folder.appendingPathComponent(id)
        let commit: ([String: String]) -> Void = { fields in
            var row = fields
            row["id"] = id
            row["time"] = String(Date().timeIntervalSince1970)
            do {
                try JSONEncoder().encode(row).write(to: data.appendingPathExtension("json"), options: .atomic)
                self.finish("已接收，请回到听屿自动导入。")
            } catch {
                try? FileManager.default.removeItem(at: data)
                self.finish("保存失败，请检查可用空间。")
            }
        }
        do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        catch { finish("无法写入共享空间。"); return }

        for type in [UTType.movie, .audio, .url, .plainText] {
            guard let provider = providers.first(where: { $0.hasItemConformingToTypeIdentifier(type.identifier) }) else { continue }
            if type == .movie || type == .audio {
                // The provider's URL is only valid inside this callback.
                provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                    guard let url, let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                          size > 0, size <= 200 * 1024 * 1024 else {
                        self.finish("请选择 200 MB 以内的音视频文件。"); return
                    }
                    do {
                        try FileManager.default.copyItem(at: url, to: data)
                        commit(["fileId": id, "name": url.lastPathComponent,
                                "ext": url.pathExtension.isEmpty ? (type == .movie ? "mp4" : "m4a") : url.pathExtension])
                    } catch { self.finish("无法保存分享文件。") }
                }
            } else {
                provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, _ in
                    let text = (item as? URL)?.absoluteString ?? (item as? String)
                        ?? (item as? Data).flatMap { String(data: $0, encoding: .utf8) }
                    guard let text, !text.isEmpty else { self.finish("未收到分享链接。"); return }
                    commit(["text": String(text.prefix(16384))])
                }
            }
            return
        }
        finish("请分享抖音、小红书链接或音视频文件。")
    }

    private func finish(_ status: String) {
        DispatchQueue.main.async {
            self.message.text = status
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) {
                self.extensionContext?.completeRequest(returningItems: nil)
            }
        }
    }
}
