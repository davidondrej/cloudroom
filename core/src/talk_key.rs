//! `cloudroom talk-key NAME` watches one key for the desktop app's talk bar (docs/scopes/talk-bar.md): Electron can't
//! see a lone modifier key, or any key's release. It prints `down`, `up`, and `other` when anything else is pressed
//! meanwhile, so a shortcut like Cmd+C never counts as talking. Esc prints `escape`, and the keys the pill itself
//! uses print `pill`. It never tells which other key it was.
//!
//! On Windows `ControlMeta` is Ctrl and Win held together. Ctrl alone prints `tap` instead of `down`, and Shift while
//! both are held prints `switch`: Windows has its own use for Enter and the arrows there.
use std::io::{Read, Write};
use std::time::Duration;

const POLL: Duration = Duration::from_millis(15);

#[cfg(target_os = "macos")]
mod os {
    /// Every process's keys, as the current login session sees them.
    const SESSION: i32 = 0;
    const LEFT_MOUSE_DOWN: u32 = 1;
    const RIGHT_MOUSE_DOWN: u32 = 3;
    const KEY_DOWN: u32 = 10;
    /// Return and the number pad's Enter switch where the message goes. The right arrow picks the next project.
    const PILL_KEYS: [u16; 3] = [36, 76, 124];

    const ESCAPE: u16 = 53;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
        fn CGEventSourceCounterForEventType(state: i32, event: u32) -> u32;
        fn CGEventSourceFlagsState(state: i32) -> u64;
    }

    /// The key's own bit in the modifier flags (`NX_DEVICER…KEYMASK`). `CGEventSourceKeyState` reports the right
    /// Cmd as the left one.
    pub fn key(name: &str) -> Option<u64> {
        Some(match name {
            "MetaRight" => 0x10,
            "ShiftRight" => 0x4,
            "AltRight" => 0x40,
            "ControlRight" => 0x2000,
            _ => return None,
        })
    }

    pub fn is_down(key: u64) -> bool {
        unsafe { CGEventSourceFlagsState(SESSION) & key != 0 }
    }

    pub fn is_tap_down(_key: u64) -> bool {
        false
    }

    pub fn keep_start_menu_closed(_key: u64) {}

    fn is_pressed(key: u16) -> bool {
        unsafe { CGEventSourceKeyState(SESSION, key) }
    }

    pub fn is_escape_down() -> bool {
        is_pressed(ESCAPE)
    }

    fn presses() -> u32 {
        [LEFT_MOUSE_DOWN, RIGHT_MOUSE_DOWN, KEY_DOWN]
            .into_iter()
            .fold(0, |sum, event| {
                sum.wrapping_add(unsafe { CGEventSourceCounterForEventType(SESSION, event) })
            })
    }

    /// Counts key presses and clicks since the key went down.
    pub struct Others(u32);

    impl Others {
        pub fn new(_key: u64, _is_tap: bool) -> Self {
            Self(presses())
        }

        pub fn pressed(&mut self) -> Option<&'static str> {
            let now = presses();
            if now == self.0 {
                return None;
            }
            self.0 = now;
            Some(if PILL_KEYS.into_iter().any(is_pressed) {
                "pill"
            } else {
                "other"
            })
        }
    }
}

#[cfg(windows)]
mod os {
    const ENTER: i32 = 0x0D;
    const TAB: i32 = 0x09;
    const RIGHT_ARROW: i32 = 0x27;
    const ESCAPE: i32 = 0x1B;
    const SHIFT: i32 = 0x10;
    const CONTROL: i32 = 0x11;
    const LEFT_WIN: i32 = 0x5B;
    const RIGHT_WIN: i32 = 0x5C;
    /// Ctrl and Win held together. Not a real key code.
    const CONTROL_WIN: i32 = 0;
    /// A code no keyboard and no app uses.
    const UNUSED: u8 = 0xE8;
    const KEY_UP: u32 = 2;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetAsyncKeyState(key: i32) -> i16;
        fn keybd_event(key: u8, scan: u8, flags: u32, extra: usize);
    }

    pub fn key(name: &str) -> Option<i32> {
        Some(match name {
            "ControlMeta" => CONTROL_WIN,
            "MetaRight" => RIGHT_WIN,
            "ShiftRight" => 0xA1,
            "ControlRight" => 0xA3,
            "AltRight" => 0xA5,
            _ => return None,
        })
    }

    fn is_pressed(key: i32) -> bool {
        unsafe { GetAsyncKeyState(key) < 0 }
    }

    pub fn is_down(key: i32) -> bool {
        if key == CONTROL_WIN {
            is_pressed(CONTROL) && (is_pressed(LEFT_WIN) || is_pressed(RIGHT_WIN))
        } else {
            is_pressed(key)
        }
    }

    /// Ctrl without Win, for the double-tap.
    pub fn is_tap_down(key: i32) -> bool {
        key == CONTROL_WIN && is_pressed(CONTROL)
    }

    /// Windows opens Start when Win goes up and no other key came in between. So one does.
    pub fn keep_start_menu_closed(key: i32) {
        if key == CONTROL_WIN {
            unsafe {
                keybd_event(UNUSED, 0, 0, 0);
                keybd_event(UNUSED, 0, KEY_UP, 0);
            }
        }
    }

    pub fn is_escape_down() -> bool {
        is_pressed(ESCAPE)
    }

    pub struct Others {
        is_control_win: bool,
        is_tap: bool,
        /// Whether one of the pill's own keys was down last time.
        was_down: bool,
    }

    impl Others {
        pub fn new(key: i32, is_tap: bool) -> Self {
            Self {
                is_control_win: key == CONTROL_WIN,
                is_tap,
                was_down: false,
            }
        }

        pub fn pressed(&mut self) -> Option<&'static str> {
            let own: &[i32] = match (self.is_control_win, self.is_tap) {
                (false, _) => &[ENTER, TAB, RIGHT_ARROW],
                (true, false) => &[SHIFT],
                // Ctrl+Shift switches the keyboard's language.
                (true, true) => &[],
            };
            // Mouse buttons and every key, without the modifiers that make up the key itself.
            let is_other = |key: i32| match key {
                0x10..=0x12 | LEFT_WIN | RIGHT_WIN | 0xA2 | 0xA3 => false,
                0xA0 | 0xA1 => self.is_control_win && self.is_tap,
                // AltGr is a hidden left Ctrl and the right Alt.
                0xA4 | 0xA5 => self.is_control_win,
                _ => !own.contains(&key),
            };
            if (0x01..=0xFE).any(|key| is_other(key) && is_pressed(key)) {
                return Some("other");
            }
            let was_down = self.was_down;
            self.was_down = own.iter().any(|key| is_pressed(*key));
            (self.was_down && !was_down).then_some(if self.is_control_win {
                "switch"
            } else {
                "pill"
            })
        }
    }
}

pub fn cli(args: &[String]) -> i32 {
    let Some(key) = args.first().and_then(|name| os::key(name)) else {
        eprintln!(
            "Usage: cloudroom talk-key MetaRight|ControlRight|AltRight|ShiftRight|ControlMeta"
        );
        return 2;
    };
    // The app holds stdin open, so this ends with the app, however the app ends.
    std::thread::spawn(|| {
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        std::process::exit(0);
    });
    let mut out = std::io::stdout();
    let mut say = |line: &str| {
        if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
            std::process::exit(0);
        }
    };
    say("ready");
    // Since the key went down, until something else is pressed too.
    let mut alone: Option<os::Others> = None;
    let mut was = "up";
    let mut escaped = false;
    loop {
        let now = if os::is_down(key) {
            "down"
        } else if !os::is_tap_down(key) {
            "up"
        } else if was == "down" || was == "spent" {
            // Ctrl, still held after Win: no tap.
            "spent"
        } else {
            "tap"
        };
        if now != was {
            escaped = false;
            let is_held = now == "down" || now == "tap";
            alone = is_held.then(|| os::Others::new(key, now == "tap"));
            if now == "down" {
                os::keep_start_menu_closed(key);
            }
            if is_held {
                say(now);
            } else if was != "spent" {
                say("up");
            }
            was = now;
        } else if was != "up" && os::is_escape_down() {
            if !escaped {
                say("escape");
            }
            escaped = true;
            alone = None;
        } else if let Some(pressed) = alone.as_mut().and_then(os::Others::pressed) {
            if pressed == "other" {
                alone = None;
            }
            say(pressed);
        }
        std::thread::sleep(POLL);
    }
}
