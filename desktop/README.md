# MAS Messenger (Windows 10 / 11)

MAS system එකේ **chat, voice call (1:1 / group 4 දක්වා), screen share (බලන්න විතරයි)** — පොඩි desktop window එකක.
System එකේම `/messenger/` page එක Microsoft Edge WebView2 එකෙන් open කරනවා — sign-in, API, rules ඔක්කොම website එකේ වගේමයි.

## Install (admin නැතුව)

1. **Python 3.10+** (3.12 / 3.13 හොඳයි) නැත්නම්:
   - https://www.python.org/downloads/windows/ → *Windows installer (64-bit)*
   - Installer එකේ **"Add python.exe to PATH"** tick කරන්න, **"Use admin privileges when installing py.exe"** untick කරන්න → *Install Now* (ඔයාගේ user folder එකට යනවා, admin ඕනේ නැහැ)
   - නැත්නම් Command Prompt එකේ: `winget install -e --id Python.Python.3.12 --scope user`
2. මේ `desktop` folder එක **extract** කරලා `setup.bat` double-click කරන්න.
3. පළමු වතාවට system එකේ website address එක අහනවා (Chrome එකේ open කරන එකමයි).
4. Start menu / Desktop එකේ **MAS Messenger** shortcut එක හැදෙනවා. "Start with Windows" අහනකොට Y / N.

Install වෙන තැන: `%LOCALAPPDATA%\MASMessenger` (මේ Windows user ට විතරයි). Uninstall: ඒ folder එකේ `app\uninstall.bat`.

## පාවිච්චි කරන හැටි

- System එකේ username / password එකෙන් sign in වෙන්න.
- Window එක close කළාම app එක **tray** එකේ (පහළ දකුණේ) දිගටම run වෙනවා — message / call ආවම Windows notice එකක් එනවා, call එකකදී window එක ඉස්සරහට එනවා.
- Tray icon right-click → *Open* / *Start with Windows* / *Quit*.
- පළමු call එකේදී microphone permission එක අහනවා → **Allow**.
- App එක open කළාම **මුලින්ම system එකේ login** එක එනවා → sign in වුණාම මුළු system එකම (Day plan, Uploads, Pick, Reports…) website එකේ වගේමයි.
- පොඩි chat window එකට: උඩ bar එකේ **💬 Messenger** (නැත්නම් tray → *Messenger*). ආපහු: Messenger එකේ **System** (නැත්නම් tray → *Full system*).
- App එක ඇතුලේ system එක "light" විදිහට run වෙනවා — background animation / glass blur නැහැ, PC එක හිර වෙන්නේ නැති වෙන්න.
  - Excel / zip download කරද්දී *Save as* window එකක් එනවා (Downloads folder එක).
  - අලුත් tab එකක open වෙන links (උදා: share links) ඔයාගේ normal browser එකේ open වෙනවා.
  - Website update එකකට පස්සේ: tray → **Reload** (app එකේ Ctrl+Shift+R නැහැ).
- **Screen share**: call එකක් ඇතුලේ **Share** → share කරන්න ඕනේ screen / window එක තෝරන්න. අනිත් අයට බලන්න විතරයි (control කරන්න බැහැ). නවත්වන්න *Stop share*.

## Notes

- Microsoft Edge WebView2 Runtime Windows 10 / 11 එකේ already තියෙනවා. නැත්නම්: https://developer.microsoft.com/microsoft-edge/webview2/ (Evergreen, per-user install වෙනවා).
- Password / token එකක් app එක disk එකට ලියන්නේ නැහැ — sign-in එක browser එකක් වගේ WebView2 profile එකේ තියෙනවා (`%LOCALAPPDATA%\MASMessenger\webview`).
- Logs: `%LOCALAPPDATA%\MASMessenger\messenger.log` (app එක හිර වුණොත් මේ file එක එවන්න).
- අලුත් version එකක් දාද්දී setup.bat එකෙන් පරණ app එක (tray එකේ run වෙන) auto close කරනවා.
- Office network එකෙන් පිට call වලට TURN relay (Cloudflare Worker Secrets `TURN_KEY_ID` / `TURN_KEY_TOKEN`) ඕනේ — website එකේ වගේමයි.
- Screen share / desktop app පාවිච්චියට IT / management approval ගන්න (internal data).

---

**English:** The app can also open the whole system (System button / tray → Full system; 💬 Messenger to go back). Install Python 3.10+ for your user (no admin), extract this folder, run `setup.bat`, enter the system's website address once. The app opens the system's `/messenger/` page in WebView2, lives in the tray, shows Windows notices for messages and calls, and supports view-only screen share inside calls. Uninstall with `%LOCALAPPDATA%\MASMessenger\app\uninstall.bat`.
