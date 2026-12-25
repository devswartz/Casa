import AVKit
import UIKit

/*
 * Plays a downloaded title full screen with the system player, and records
 * where the person is, for casa to be told (DownloadManager.watched).
 *
 * The iPhone app is portrait only (Info.plist). This screen may turn: while it
 * is open the app delegate allows landscape (`DownloadPlayer.isOpen`).
 */
@MainActor
final class DownloadPlayer: NSObject, AVPlayerViewControllerDelegate {
    private static var current: DownloadPlayer?
    static var isOpen: Bool { current != nil }

    private let record: String
    private let runtime: Double
    private let player: AVPlayer
    private let screen = AVPlayerViewController()
    private var ticks: Any?
    private var ended: NSObjectProtocol?

    static func play(_ r: DownloadRecord) {
        guard current == nil, let path = r.path, let top = DownloadManager.topController() else { return }
        BookAudio.instance?.pause()
        try? AVAudioSession.sharedInstance().setActive(true)
        let p = DownloadPlayer(record: r.id, runtime: r.runtime, asset: AVURLAsset(url: DownloadManager.file(path)))
        current = p
        top.present(p.screen, animated: true)
        p.begin(at: r.position, subtitle: r.subtitle)
    }

    private init(record: String, runtime: Double, asset: AVURLAsset) {
        self.record = record
        self.runtime = runtime
        player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
        super.init()
        screen.player = player
        screen.delegate = self
        // One place to watch from: the position is saved when this screen closes.
        screen.allowsPictureInPicturePlayback = false
    }

    private func begin(at position: Double, subtitle: DownloadSubtitle?) {
        Task {
            if let item = player.currentItem, let group = try? await item.asset.loadMediaSelectionGroup(for: .legible) {
                item.select(subtitle.flatMap { DownloadManager.choose($0, in: group) }, in: group)
            }
            if position > 5 { _ = await player.seek(to: CMTime(seconds: position, preferredTimescale: 600)) }
            guard Self.current === self else { return }       // closed already
            ticks = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 10, preferredTimescale: 1), queue: .main) { [weak self] t in
                MainActor.assumeIsolated { self?.save(t.seconds) }
            }
            ended = NotificationCenter.default.addObserver(
                forName: .AVPlayerItemDidPlayToEndTime, object: player.currentItem, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.screen.dismiss(animated: true) { self.close() }
                }
            }
            player.play()
        }
    }

    private func save(_ seconds: Double) {
        // The first moments of a title are not a position worth telling anyone.
        guard seconds.isFinite, seconds > 5 else { return }
        DownloadManager.shared.watched(record, position: seconds)
    }

    func playerViewController(
        _ playerViewController: AVPlayerViewController,
        willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator
    ) {
        // A swipe down can be taken back: only a finished one closes.
        coordinator.animate(alongsideTransition: nil) { context in
            if !context.isCancelled { self.close() }
        }
    }

    private func close() {
        guard Self.current === self else { return }
        player.pause()
        // Without `ticks` it never began playing, so there is no position to save.
        var toTheEnd = false
        if let ticks {
            player.removeTimeObserver(ticks)
            let at = player.currentTime().seconds
            save(at)
            toTheEnd = DownloadRules.watched(position: at, runtime: runtime)
        }
        if let ended { NotificationCenter.default.removeObserver(ended) }
        ticks = nil
        ended = nil
        screen.player = nil
        Self.current = nil
        DownloadManager.topController()?.setNeedsUpdateOfSupportedInterfaceOrientations()
        DownloadManager.shared.stoppedWatching(record, toTheEnd: toTheEnd)
    }
}
