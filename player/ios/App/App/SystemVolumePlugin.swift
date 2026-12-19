import Capacitor
import MediaPlayer
import UIKit

// MPVolumeView owns the system volume. WKWebView may play in a different
// audio session, so the app's AVAudioSession.outputVolume can be stale.
private final class SystemVolumeControl: UIView {
    private let volumeView = MPVolumeView()
    private let percent = UILabel()
    private weak var currentSlider: UISlider?
    private var displayedPercent: Int?
    private var displayLink: CADisplayLink?

    override init(frame: CGRect) {
        super.init(frame: frame)
        overrideUserInterfaceStyle = .light
        volumeView.tintColor = UIColor(red: 0.57, green: 0.31, blue: 0.92, alpha: 1)
        addSubview(volumeView)
        percent.font = .monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
        percent.textColor = UIColor(red: 0.44, green: 0.37, blue: 0.56, alpha: 1)
        percent.textAlignment = .right
        addSubview(percent)
    }

    required init?(coder: NSCoder) { return nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        percent.frame = CGRect(x: bounds.width - 42, y: 0, width: 42, height: bounds.height)
        volumeView.frame = CGRect(x: 0, y: 0, width: max(0, bounds.width - 54), height: bounds.height)
        volumeView.layoutIfNeeded()
        refreshSlider()
    }

    private func findSlider(in view: UIView) -> UISlider? {
        if let slider = view as? UISlider { return slider }
        for child in view.subviews {
            if let slider = findSlider(in: child) { return slider }
        }
        return nil
    }

    private func refreshSlider() {
        // Some routes replace the slider with a device name.
        guard let slider = findSlider(in: volumeView), !slider.isHidden else {
            currentSlider = nil
            displayedPercent = nil
            percent.text = nil
            return
        }
        currentSlider = slider
        slider.maximumTrackTintColor = UIColor(red: 0.88, green: 0.83, blue: 0.97, alpha: 1)
        let track = slider.convert(slider.trackRect(forBounds: slider.bounds), to: volumeView)
        volumeView.frame.origin.y = bounds.midY - track.midY
        updatePercent(slider)
    }

    private func updatePercent(_ slider: UISlider) {
        let value = Int((slider.value * 100).rounded())
        guard displayedPercent != value else { return }
        displayedPercent = value
        percent.text = "\(value)%"
    }

    // Side keys need not send .valueChanged. Sample the visible slider before
    // drawing the next frame, rediscovering it only when the route changes.
    @objc private func syncVolume() {
        if let slider = currentSlider, !slider.isHidden, slider.isDescendant(of: volumeView) {
            updatePercent(slider)
        } else {
            refreshSlider()
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        displayLink?.invalidate()
        displayLink = nil
        guard window != nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(syncVolume))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }
}

@objc(SystemVolumePlugin)
public final class SystemVolumePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SystemVolumePlugin"
    public let jsName = "SystemVolume"
    public let pluginMethods: [CAPPluginMethod] = ["show", "hide"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private var control: SystemVolumeControl?

    @objc func show(_ call: CAPPluginCall) {
        #if targetEnvironment(simulator)
        call.unavailable("模拟器无法调节系统媒体音量")
        #else
        DispatchQueue.main.async {
            guard let webView = self.webView,
                  let x = call.getDouble("x"), let y = call.getDouble("y"),
                  let width = call.getDouble("width"), let height = call.getDouble("height"),
                  let viewport = call.getDouble("viewport"), viewport > 0, width > 0, height > 0
            else { call.reject("音量控件无法显示"); return }

            let scale = webView.bounds.width / viewport
            let frame = CGRect(x: x * scale, y: y * scale, width: width * scale, height: height * scale)
            if let control = self.control {
                control.frame = frame
            } else {
                let control = SystemVolumeControl(frame: frame)
                webView.addSubview(control)
                self.control = control
            }
            call.resolve()
        }
        #endif
    }

    @objc func hide(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.control?.removeFromSuperview()
            self.control = nil
            call.resolve()
        }
    }
}
