CLASP Link 1.2   /   Windows x64
================================

Open the phone button in CLASP on Windows, or extract the standalone ZIP to a local
folder and open CLASP-Link.exe as your normal Windows user. Opening Link again
brings the same window forward. Sharing starts only when you choose it.
The executable includes the .NET runtime. There is no service, installer, startup item,
trusted certificate or automatic firewall rule. This build is unsigned. Verify its
SHA-256 against the digest supplied with your release.

Pair a laptop for inference
---------------------------

1. Load a Clasped model on the Windows host. Choose Laptop in Link. Only the model
   is shared. Your laptop runs its tools and retains its own project permissions.
2. Select your trusted private IPv4 network or the Tailscale tunnel address. Both
   devices must already be connected. Keep firewall and tailnet policy enabled.
   Never forward a port. A carrier-grade NAT address alone does not qualify.
3. Select Start pairing. Transfer the one-time code securely to CLASP on your
   laptop. Confirm its address and model here. Leave Remember checked only on
   a computer you trust. The laptop has a separate saved key from the phone.
4. Prompts, selected images, tool definitions and results travel to this PC.
   The model's answer, exposed reasoning, usage and tool requests return to the
   laptop. No Windows host file operations are available in this mode.
5. To switch between phone and laptop, stop sharing first. Disconnect ends the
   current grant. A remembered laptop can reconnect while its sharing is active.
   Use Stop sharing or close Link to end the listener, or Forget laptop to remove
   its saved trust. Never share a pairing code in chat.

Use a loaded Clasped model on a phone
--------------------------

1. Use the same trusted private network on both devices. Load a model in the
   updated Clasped runtime on Windows. If the runtime was already open when
   updated, close it normally after your current task and reopen it first.
2. Open Link and check "Share only the loaded Clasped model". Choose the PC's
   private adapter and start pairing. Leave "Remember" on to reconnect later.
   The phone receives model access only. PC files and tools stay private.
3. In CLASP Mobile, open Models > Clasped on PC. Enter the private one-time
   code or select the code file. Confirm the phone address and model in Link.
   Never paste codes into a chat. Delete exported copies after use.
4. On the phone, choose "Use this model". The phone runs its own tools with
   the usual approvals. It sends reviewed messages, selected images and approved
   tool results to the paired PC. The PC streams output back over pinned TLS.
   New tasks check the loaded model and its current image and context limits.
   When the model changes during a task, review the conversation and send a
   follow-up. Previous messages require a new grant when the model changes.
5. Link cannot load, switch or unload models. If the PC is busy, wait for the
   current response. If Clasped has unloaded an idle worker, reload it on the PC.

Remembered connections
----------------------

Current phones stay paired until you disconnect, stop sharing or close Link.
While paired, Link checks the model every two minutes to keep it loaded. This
can reserve GPU memory even when your phone is idle. Stop sharing to release the
connection and let the normal Clasped idle policy take over. Link cannot start a
stopped model. Older clients that request timed access still use 15-minute sessions.

After a phone disconnect, a remembered model connection can reconnect while sharing
is enabled. On later visits, open Link and start sharing on the original private
adapter, then choose Reconnect on your phone. Stopping sharing or closing Link
disables the listener. Choose Forget phone on the PC to remove the saved trust.
Choose Forget PC after disconnecting on Android to remove the phone key.

Link remembers one phone. Windows protects its TLS identity and the phone's
public key with DPAPI for this Windows user. Android keeps its signing key in
Android Keystore and pins the PC certificate and private address. Session
tokens stay in memory. An address or port change, reinstall, or certificate
expiry after one year may require forgetting the phone and pairing again.
Only allow Link on trusted private networks. Do not forward ports.

Share a project folder
----------------------

Leave model sharing unchecked. These file sessions always require a fresh code.

1. Connect the phone and PC to the same trusted private network. Alternatively, connect
   a data cable and enable USB tethering in Android. A charging cable alone cannot give
   access to PC files. Android device support and network policies vary.
2. In Link, choose one local project folder on a fixed drive. Use a project with no
   secrets. Every paired phone can list, search and read eligible files in that folder.
   Choose the private IPv4 address of the matching adapter. Refresh if you connected
   the cable after starting Link. Leave optional tools off for simple file access.
3. Select Start pairing. If Windows requests network permission, allow only the trusted
   private network if your policy permits. Keep your firewall enabled. Do not forward
   ports or use public networks. The program binds the chosen IP and a temporary port.
4. Save the code as a .txt file outside the project, transfer it privately to your phone
   and select it in CLASP Mobile's Devices panel. You can also paste the whole code.
   Treat it as a password. Clipboard sync or history may keep a copy. Delete exported
   copies once paired. Codes expire in 5 minutes and work once.
5. Check the phone address and exact folder on the PC. Approve only the phone you
   are pairing before the one-time code expires. The approval displays how long
   access lasts. The phone pins the temporary TLS certificate from the code.
   A second token lives in memory and works only for that phone address and session.
6. Select Stop and revoke on the PC to disconnect immediately. Closing Link revokes
   access too. The phone sends a disconnect request when possible. If communication
   fails, stop Link on the PC before pairing again. No pairing is restored after exit.

File access
-----------

Enter relative paths such as src/main.ts. Leave the path blank to list or search from
the selected root. Lists return up to 200 entries. Search matches literal text without
case sensitivity, up to 80 lines, 300 files, 2,500 entries and 10 levels. Files must be
UTF-8 text up to 128 KiB. File tools exclude hidden items, links, common key files,
credential filenames and some generated folders. These rules cannot detect every
secret in ordinary project files. Use a separate copy of the project when needed.

Optional programs
-----------------

Enable these individually before pairing. Each requires your PC approval to run, then
a second review before its output can reach the phone. Check the executable path,
folder and request. Deny any result containing sensitive data. These are programs on
the PC with their own permissions. The file tool filters do not constrain them.
Requests can run until the program exits or you cancel. Stop and revoke cancels
ongoing work. Stopping a program cannot undo work it has already performed.

* Git status and diff require Git for Windows and a project root with its own .git
  directory. Diff shows unstaged tracked changes. Use trusted repositories only.
* Node.js tests use the fixed command node --test. Project code runs under your Windows
  account with its normal file and network access. There is no test sandbox. Inspect
  the project first and leave this option off for unfamiliar work.
* Codex uses a current codex.exe on PATH with an existing CLI sign-in and a configured
  Windows read-only sandbox. Run codex login on the PC if needed. The phone supplies
  a prompt via stdin, never CLI arguments or a provider key. Link requests a read-only
  ephemeral run with user configuration ignored. The provider may receive context and
  usage may cost money. A read-only filesystem policy can still permit reads outside
  the selected folder. Only the reviewed final stdout is eligible to return to the
  phone. If the CLI or sandbox is unavailable, the request fails.

Help
----

If no adapter is shown, check tethering or private Wi-Fi and select Refresh. Networks
with client isolation may block device-to-device traffic. If verification fails, check
both clocks, stop the old session and generate a fresh code. A running VPN may change
the address. Use ordinary local folders outside cloud sync placeholders. For optional
programs, install the corresponding executable on the PC, make it available in PATH
and restart Link. The helper accepts no shell commands or arbitrary execution options.

Sources for platform setup
--------------------------

https://developers.openai.com/codex/cli/reference/
https://developer.android.com/develop/connectivity/usb/host
https://learn.microsoft.com/en-us/aspnet/core/fundamentals/servers/kestrel/endpoints
