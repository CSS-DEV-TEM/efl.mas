# MAS Mailer (Windows 10 / 11)

Office PC එකක background එකේ run වෙලා, MAS system එකේ **Packing List mails සහ system එකෙන් ලියන mails** Gmail SMTP හරහා යවනවා.
සාමාන්‍යයෙන් mails යවන්නේ Gmail script එක. ඒකේ දවසේ limit එක (recipients 100) ඉවර වුණාම, ඉතුරු ඒවා මේ program එක Gmail SMTP එකෙන් යවනවා (Settings එකේ "Every mail first" තෝරලා හැම mail එකම මේකෙන් යවන්නත් පුළුවන්).
ඕනෙම user කෙනෙක් කරන Pick එකක mails මේකෙන් යනවා — PC එකේ ඉන්න කෙනාගේ ඒවා විතරක් නෙවෙයි.
Planner team එකේ mails වලට reply කරන්නේ හැමදාම Gmail script එකෙන්.

## Download
System එකේ **Settings → Email auto → Mail sending → MAS Mailer**:
- **⬇ Download MAS Mailer** — මේ program එක (ඕනෙම PC එකකට).
- **Make a key** → **⬇ Download set-up file** (`mas-mailer-setup.json`) — API address + key. setup.bat එක Downloads folder එකෙන් ඒක auto ගන්නවා (key එක type කරන්න ඕනේ නැහැ). පාවිච්චි කළාට පස්සේ setup එක ඒක මකනවා.

## ඕනේ දේවල්
- Gmail script එක run වෙන **Gmail account එකම**: **2-Step Verification ON** → **App passwords** → "MAS Mailer" → අකුරු 16ක password එක.
- Python 3.9+ — නැත්නම් setup.bat එකෙන්ම මේ Windows user ට install කරනවා (admin නැතුව, python.org එකෙන්).

## Install (admin නැතුව)
1. MAS-Mailer.zip extract කරලා **setup.bat** double-click.
2. Python නැත්නම් "Install Python … now" → **Y**.
3. Set-up file එකෙන් API address + key පිරිලා එනවා (Enter ඔබන්න). Gmail address + App password දෙන්න (password එක පේන්නේ නැහැ — ඒක හරි).
4. "the system: OK" / "Gmail sign-in: OK" ආවම Windows එක්කම auto start වෙනවා (window එකක් නැහැ). Test mail එකක් යවලා බලන්න.
5. System එකේ Settings → Email auto → Mail sending: **MAS Mailer: Online**.

PC එක on වෙලා, ඒ Windows user login වෙලා තියෙන්න ඕනේ (lock කරලා තිබ්බට කමක් නැහැ).

## Notes
- App password එක Windows DPAPI වලින් encrypt කරලා මේ Windows user ට විතරයි (`%LOCALAPPDATA%\MASMailer\config.json`). GitHub / code එකේ නැහැ.
- Gmail account එකේ password එක වෙනස් කළොත් App password එක අවලංගු වෙනවා → අලුත් එකක් හදලා setup.bat ආයේ run කරන්න.
- Log: `%LOCALAPPDATA%\MASMailer\mailer.log`. Remove: `%LOCALAPPDATA%\MASMailer\app\uninstall.bat`.
- IT / management approval ගන්න (internal data).
