# Use your desktop GPU from a Windows laptop

Install the same Windows build of CLASP (0.4.11 or later) on both computers. You only need the model weights on the desktop. This connection shares the active Clasped model. The laptop runs your CLASP session, tools and workspace. It does not get a desktop file browser or remote shell.

## Pair before you travel

1. [Install Tailscale for Windows](https://tailscale.com/docs/install/windows) on both PCs and sign in to the same private network. Keep the desktop awake. If you only need sharing at home, a private LAN also works.
2. On the desktop, open **Models → Clasped**. Load a model, then choose **Models → Linked PC → Share this PC**. Use **Laptop / model only** in the bundled CLASP Link.
3. Choose the **Tailscale** network adapter for use away from home, even when both machines are on your Wi-Fi. Select **Start pairing**. Copy the one-time code and transfer it privately to your laptop. It expires in five minutes. Treat it as a secret.
4. On the laptop, open **Models → Linked PC** in Chat or IDE. If a local Clasped model is active, release it first. Paste the code and select **Pair & use**. Confirm the desktop address on the laptop, then check the connecting device and approve on the desktop. Decline any unexpected prompt.
5. To reconnect on future visits, opt into remembering the pairing on both computers. Each side can decline. Check the displayed model, input types and context size. In an empty laptop workspace, ask CLASP to create a small text file and read it back. The file should appear on the laptop. For a travel check, connect the laptop to a phone hotspot while leaving the desktop at home.

## Next time

Leave CLASP, its loaded model and model sharing running on the desktop. After restarting it, load the model and select **Start sharing** on the original adapter. In **Linked PC** on the laptop, choose **Reconnect & use**. A remembered pairing does not start the desktop or turn sharing on remotely. One laptop and one active connection are supported. Phone mode is separate.

**Check model** refreshes the laptop after the desktop changes model. If the model or session changes during a task, requests using the old selection stop. Review any earlier tool results before resuming. **Disconnect** restores the laptop’s saved provider. A live link has no 15-minute cutoff. To revoke access, stop sharing and **Forget laptop** on the desktop. **Forget** on the laptop clears its own saved pairing. Forget on both machines and pair again after an address change, expired certificate or lost device.

## What crosses the network

The desktop receives model inputs, including the prompt, selected conversation history, attachments, tool definitions and results, including any file contents the laptop puts into context. Its model can request actions, which the laptop checks through the existing tool and permission system. Connect only to a trusted desktop. The linked model replaces the main provider for this session. Separately configured cloud specialists and external tools still use their own settings.

CLASP Link listens on the selected private IPv4 address. It uses a pinned TLS certificate and proof of possession of the paired laptop key. The saved pairing uses Windows user protection on both computers. The laptop uses [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage). Treat other software running as that same Windows user as part of your trust boundary. The one-time code and active bearer token are not saved as reconnect credentials.

## If it cannot connect

- Check that both machines show online on the same Tailscale network. If the host shows only Wi-Fi, connect Tailscale and choose **Refresh**. A [100.x address](https://tailscale.com/docs/concepts/tailscale-ip-addresses) by itself does not establish a trusted tunnel. A saved LAN pairing needs to be replaced with a Tailscale pairing for travel.
- Check access rules for these two devices and local firewall policy. CLASP leaves Windows Firewall settings alone. Do not expose a model port publicly or forward router ports. See [Tailscale’s firewall guidance](https://tailscale.com/docs/reference/faq/firewall-ports).
- If **Share this PC** is unavailable, load a Clasped model in this version of CLASP. An older independent runtime, a custom transport or a standalone NInfer server may lack laptop support. Start the bundled Link through Models.
- If the PC is busy, wait for the other job to finish. For images choose a vision model. The current link accepts embedded still PNG, JPEG or WebP up to one megapixel each and a 16 MiB request.
- Before a Windows update, finish active tasks, stop sharing and close CLASP Link. If the in-app installer names a blocking process, close that window and choose **Retry install**. An older build with the previous updater may require one manual install over the existing installation. Keep your existing installation directory and Windows account.
