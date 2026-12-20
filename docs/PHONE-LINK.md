# Pair your phone with CLASP

On Windows, load a Clasped model and press the phone beside **Models** in Chat or IDE. You can also open **Models → Clasped → Pair phone**. This opens CLASP Link. Sharing stays off until you start it.

1. Connect the phone and PC to the same trusted private network or use USB tethering.
2. Select your network adapter. Leave **Share only the loaded Clasped model** checked for inference. To share files instead, choose a folder and review the allowed tools.
3. Choose **Start pairing**. On Android, open **Models → Clasped on PC** or **Devices → Pair a Windows PC**. Enter the one-time code or choose its file. Keep the code private and approve the correct phone on Windows.
4. For model sharing, select **Use this model** on Android. Link keeps the selected worker loaded while paired, which can occupy GPU memory. Your phone runs its own tools.

The pairing code expires after five minutes. With Link 1.2 and Mobile 1.8.1, the connection has no session timer. **Disconnect** ends current access. **Stop sharing** or closing Link disables the listener. If you remembered a phone, use **Start sharing** and **Reconnect** next time, or **Forget phone** to remove trust. A model change requires review. Sleep or a lost network can interrupt work.

In Mobile settings, choose **Until done** under task preferences to remove a saved tool-step limit. **Max** uses available model output space. Choose **Access → Until I turn it off** for ongoing reads in the current workspace and model. Writes and sensitive actions still require review.

## Building on Windows

The desktop build runs `scripts/bundle-phone-link.ps1`. Install the .NET 10 SDK with the Windows x64 runtime packs. With an empty package cache, run `./phone-link/Publish.ps1 -AllowNuGet` once. The normal packaging step builds from the local cache, verifies the archive and includes the helper, license notices and phone transport. No Android APK or model weights are required.
