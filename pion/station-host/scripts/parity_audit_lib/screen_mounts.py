"""Member screen and sign-in dispatch that crosses actors and wait pools."""

SESSIONS = "pion/station-host/host_sessions/src/"
CONNECTS = "pion/station-host/host_connects/src/"

SCREEN_MEMBER = (SESSIONS + "members.pion", [
    'bits[1] == "screens"', "MemberScreens(MemberScreens::{connects,ask,path,data:owner.data})",
])
SCREEN_POOL = (SESSIONS + "pool.pion", ["Some(MemberScreens(job)) => job.run(w)"])
SCREEN_REPLY = (SESSIONS + "member_screens.pion", ["let rep = self.read(w)", "self.ask.answer(rep.status"])
SIM_CALL = (SESSIONS + "member_screens.pion", [
    "host_connects::simulator_screen_id(parts[2]).is_some()", "self.connects.simulator_screen_request(w,stop,words,ask.method,ask.path,ask.body,",
])

BROWSER_MEMBER = (SESSIONS + "members.pion", [
    'if ask.method == "POST" && (path == "/screens/browser" || host_connects::is_browser_screen_action(path))',
    "BrowserScreenAsked(BrowserScreenAsked::{connects:live,ask,path})",
])
BROWSER_ACTOR = [
    (SESSIONS + "pool.pion", ["Some(BrowserScreenAsked(job)) => job.run()"]),
    (SESSIONS + "browser_call.pion", ["self.connects.open_browser_screen(self.path,", "self.ask.answer(reply.status"]),
    (CONNECTS + "chrome_user_tabs.pion", ["self.submit_browser_screen(path,raw,", "BrowserCmd::BrowserScreenRequest(path,raw,done)"]),
    (CONNECTS + "browser_actor.pion", ["browser_user_action(w,proc_scope,browser.chrome,path,doc)"]),
]
BROWSER_ACTION = (CONNECTS + "chrome_user_actions.pion", [
    'parts.length() == 4 && parts[1] == "screens"', "if !is_browser_screen_action(path)",
    "let action = parts[3]", "host.apply_user(w,s,tab,action,address)",
])

SCREEN_MOUNTS = [
    {"fn": "MemberScreens::read", "file": SESSIONS + "member_screens.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY]},
    {"fn": "ConnectsHandle::simulator_screen_request", "file": CONNECTS + "simulator_screens.pion", "prefix": "", "strip": "",
     "methods": None, "route_prefix": ("screens",), "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY, SIM_CALL]},
    {"fn": "simulator_actions", "file": CONNECTS + "simulator_screens.pion", "prefix": "", "strip": "", "methods": None,
     "segments": (("screens",), 3, "verb"), "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY, SIM_CALL,
         (CONNECTS + "simulator_screens.pion", ['let verb = parts[3]', 'if parts.length() != 4',
             "simulator_actions(w,stop,device,views,words,method,verb,args,recording)"])],
    },
    {"fn": "ConnectsHandle::desktop_screen_route", "file": CONNECTS + "screen_routes.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": (SESSIONS + "members.pion", ["if let Some(response) = connects.desktop_screen_route(", "return Some(response)"])},
    {"fn": "browser_user_action", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "evidence": BROWSER_MEMBER, "chain": BROWSER_ACTOR},
    {"fn": "ChromeHost::apply_user", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "segments": (("screens",), 3, "action"), "evidence": BROWSER_MEMBER, "chain": [*BROWSER_ACTOR, BROWSER_ACTION],
    },
    {"fn": "update_user_tab", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "segments": (("screens",), 3, "action"), "evidence": BROWSER_MEMBER, "chain": [*BROWSER_ACTOR, BROWSER_ACTION,
         (CONNECTS + "chrome_user_actions.pion", ["with_chrome_tab(w,p.ws,p.stop,active.target,", "update_user_tab(conn,wake,sid,active,action,address)",
             "self.put_user(updated)"])],
    },
    {"fn": "machine_login_browser_id", "file": SESSIONS + "machine_login_page.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": (SESSIONS + "profiles_member.pion", [
         "if let Some(id) = machine_login_browser_id(ask.method,path)", "return Some(self.machine_login_page(w,id,ask))"]),
     "chain": [(SESSIONS + "machine_login_page.pion", ["fn ProfileDoor::machine_login_page", "self.later(OpenLoginPage(connects,page,"])],
    },
]
