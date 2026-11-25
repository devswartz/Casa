import UserNotifications

/// Rich push. Without this target a Frigate alert arrives as text and the
/// snapshot — the only reason that notification is worth having — is lost.
///
/// This runs in its own process with NO session, which is why the aggregator
/// serves snapshots from a signed, expiring URL (`/api/v1/snapshot/:id?exp=&sig=`)
/// rather than a session-authenticated one.
class NotificationService: UNNotificationServiceExtension {
    private var handler: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        handler = contentHandler
        content = request.content.mutableCopy() as? UNMutableNotificationContent
        guard let content,
              let urlString = content.userInfo["casa_image"] as? String,
              let url = URL(string: urlString) else {
            contentHandler(request.content)
            return
        }

        let task = URLSession.shared.downloadTask(with: url) { tmp, response, _ in
            defer { contentHandler(content) }
            guard let tmp,
                  let http = response as? HTTPURLResponse, http.statusCode == 200 else { return }
            // The attachment must have a file extension iOS recognises.
            let ext = (http.mimeType == "image/png") ? "png" : "jpg"
            let dest = tmp.deletingLastPathComponent()
                .appendingPathComponent(UUID().uuidString + "." + ext)
            do {
                try FileManager.default.moveItem(at: tmp, to: dest)
                let attachment = try UNNotificationAttachment(identifier: "snapshot", url: dest)
                content.attachments = [attachment]
            } catch {
                NSLog("casa: could not attach snapshot: \(error.localizedDescription)")
            }
        }
        task.resume()
    }

    /// iOS gives the extension ~30s. If the download has not finished, deliver
    /// the text rather than nothing.
    override func serviceExtensionTimeWillExpire() {
        if let handler, let content { handler(content) }
    }
}
