// What of a UI fault leaves the device: its category alone, never its text (which can hold editor keys made from file
// paths, a topic's name and parameters, a node's or a view's id). The app sorts its faults by this list, kept by hand
// in its order (pion/app/packages/stillfail/src/ui_faults.pion), and both cores take no other category, whatever an
// app sends (the Pion core's pion/client-core/packages/present/src/client_reports.pion).

/** How a fault's text is recognised: the whole of it, or how it starts. */
export const UI_FAULTS: readonly { said: string; whole: boolean; category: string }[] = [
  { said: "Ctx::editor: one Field given to two editors in one build (", whole: false, category: "editor field reused" },
  { said: "Ctx::editor: a Field given to ", whole: false, category: "editor field already in tree" },
  { said: "field: one Field given to two fields of the tree's: a Field is one editor's", whole: true, category: "tree field reused" },
  { said: "scene: a frame put together round layers drawn again where they were not kept: ", whole: false, category: "scene layer conflict" },
  { said: "presented beside a node of the tree, drawn by the old frame: a kind of panel panel_node does not take yet", whole: true, category: "panel cannot be presented" },
  // What the app's first page reads that its shell does not say (sfapp's first_page_node) and what is read of a source
  // put by at rest (sfbase's source_owner): the topic's name and parameters after these words stay on the device.
  { said: "first_page_node (stillfail/src/sfapp/app.mbt): the first page reads ", whole: false, category: "first page read undeclared" },
  { said: "parked-source-raw-read: ", whole: false, category: "parked source raw read" },
  // Invar's own (ui's init_order, tree_native, tree_stream, native; view's room, zz_invar_list_lift, view, shared): where an
  // effect was made, a view's id, a shared thing's id and a count after these words stay on the device.
  { said: "[EFFECT_IN_WATCH] An effect made as a frame is read (a build, an after_build, a Ctx::tell) is let go as the next frame is read. Effect made at ", whole: false, category: "effect in watch" },
  { said: "[EFFECT_IN_COMPUTED] An effect made as a computed's getter runs is made anew every time and has no owner to stop it. Effect made at ", whole: false, category: "effect in computed" },
  { said: "native: one native view given to two nodes of the tree's: a view is shown in one place", whole: true, category: "native view reused" },
  { said: "stream: one stream given to two nodes of the tree's: a stream is drawn in one place", whole: true, category: "stream reused" },
  { said: "NativeView::grab_frame: view ", whole: false, category: "native grab in progress" },
  { said: "NativeView::grab_shown: view ", whole: false, category: "native grab in progress" },
  { said: "View::by_room: its own box said by the room it is given, as it is laid out by it: say it of what it holds", whole: true, category: "recursive room layout" },
  { said: "View::drawn_over_in: raised inside another raised node, or holding one (one level only)", whole: true, category: "raised node nested" },
  { said: "a binding told as the window's tree was laid out, left with no frame asked for it: told again by each of the ", whole: false, category: "binding left without frame" },
  { said: "shared: ", whole: false, category: "shared key conflict" },
  // Which step of a chat's list lost what was sent from here (the app's chat_sent_unseen_said): each set of its flags is
  // a category of its own, and anything else after the same words is the one below.
  ...chatSentUnseen(),
  { said: "chat sent unseen: ", whole: false, category: "chat sent unseen" },
];

/** Each set of the flags chat_sent_unseen_said gives (listed, row, staged, held, sending): words of its own alone. */
function chatSentUnseen(): { said: string; whole: boolean; category: string }[] {
  const out: { said: string; whole: boolean; category: string }[] = [];
  for (let i = 0; i < 32; i++) {
    const b = (bit: number) => (i >> bit) & 1;
    const said = `chat sent unseen: listed=${b(4)} row=${b(3)} staged=${b(2)} held=${b(1)} sending=${b(0)}`;
    out.push({ said, whole: true, category: said });
  }
  return out;
}

/** Any other fault. */
export const UI_FAULT_OTHER = "UI fault";

/** The categories a UI fault may be reported as. */
export const UI_FAULT_CATEGORIES: readonly string[] = [UI_FAULT_OTHER, ...UI_FAULTS.map((f) => f.category)];
