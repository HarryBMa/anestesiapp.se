# Control Room

Windows 11 dock that mirrors the external monitors on the laptop screen.
Click a thumbnail to focus a monitor, click the picture to take control.
Keys: `1`-`9` switch, `R` turns the picture, `Esc` closes, hold
`Ctrl+Alt+Shift` to leave control. Right-click the dock to exit.

`control-room.exe` is portable: copy it anywhere and run it, nothing to install.
It is unsigned, so SmartScreen may ask once ("More info", "Run anyway").

Not served by the website (it is outside `public/`). Rebuild with
`cargo build --release` on Windows, or cross-compile with
`--target x86_64-pc-windows-gnu`. Settings are constants at the top of
`src/main.rs`.
