import AVFAudio
import Capacitor
import ExternalAccessory

@objc(BluetoothAudioPlugin)
public final class BluetoothAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BluetoothAudioPlugin"
    public let jsName = "BluetoothAudio"
    public let pluginMethods: [CAPPluginMethod] = ["current", "search"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    public override func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(routeChanged),
            name: AVAudioSession.routeChangeNotification, object: nil)
    }

    private var output: JSObject {
        let names = AVAudioSession.sharedInstance().currentRoute.outputs.map {
            $0.portType == .builtInSpeaker ? "本机扬声器" : $0.portName
        }
        return ["output": names.joined(separator: "、")]
    }

    @objc private func routeChanged(_ notification: Notification) {
        notifyListeners("routeChanged", data: output)
    }

    @objc func current(_ call: CAPPluginCall) {
        call.resolve(output)
    }

    // iOS only offers accessories advertising an iAP identifier in this picker.
    // Pairing alone says nothing about the current audio route.
    @objc func search(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            EAAccessoryManager.shared().showBluetoothAccessoryPicker(withNameFilter: nil) { error in
                guard let error = error as NSError? else {
                    call.resolve(["message": "已配对，请在音频输出中选择设备。"])
                    return
                }
                if error.domain == EABluetoothAccessoryPickerErrorDomain {
                    switch error.code {
                    case EABluetoothAccessoryPickerError.Code.resultCancelled.rawValue:
                        return call.resolve()
                    case EABluetoothAccessoryPickerError.Code.alreadyConnected.rawValue:
                        return call.resolve(["message": "配件已连接，可在音频输出中选择。"])
                    default: break
                    }
                }
                call.reject("未能配对。请确认设备支持 iAP 并已进入配对模式。")
            }
        }
    }
}
