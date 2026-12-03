# QueerPulse Backend

The server side of QueerPulse: it holds member data, decides who may see what, sends notifications, takes reports and produces a member's data export.

## Language

### Notifications

**Delivery**:
Whether a member can mute a **Notification kind**. A kind is either tied to a **Notification category** the member can switch off, or always delivered for a stated reason: safety, lifecycle, governance or decision. Older kinds that nobody has classified yet are always delivered with no stated reason.

**Notification kind**:
One of the fixed types of notification a member can receive, such as a new message or an event reminder. Each kind has its own delivery rule and, if it is pushed, its own push wording.
_Avoid_: notification type

**Notification category**:
A group of **Notification kinds** that a member can switch off together in their notification settings.

**Push copy catalog**:
The full set of push notification wording in English and Portuguese, with each text written once beside its **Notification kind**. Every place that shows push text reads its wording from the catalog.

**Push copy drift**:
A push text whose wording differs between the server and the installed app's background push handler, kept on purpose until someone decides which wording wins.
_Avoid_: lockstep

### Reports

**Report subject**:
A kind of thing a member can report, such as a member, a post, a venue or a studio release. Each report names one such thing.

**Report subject contract**:
The shared list of **Report subject** types and the reason codes each one offers. The frontend and the backend each check their own lists against it.

**Takedown support**:
Whether a takedown, which hides or removes content, can apply to a **Report subject**. Where it cannot, the subject carries a stated refusal reason, such as being moderated one message at a time or through its owning entity.

**Report audience**:
The people a report is routed to: the member the report is about, the staff of the business that runs the **Report subject**, and the staff of the community it belongs to.
_Avoid_: fan-out

### Data export

**Member data archive**:
The download of everything the platform holds about a member, produced on request under the data portability right (GDPR Art. 20).

**Export contributor**:
The part of the data export that builds one section of a **Member data archive**. Each domain owns the contributors for its own data.

**Archive key**:
The name of one top-level section of the **Member data archive**, such as `blocks` or `studioPlaylists`. Each archive key has exactly one **Export contributor**.

**Archive key order**:
The fixed order in which sections appear in the **Member data archive** that members receive. A new section adds its **Archive key** to it.

**Export exemption**:
A kind of member data that the **Member data archive** leaves out on purpose, with a one-line reason. A reason that starts with `Gap:` marks member data that still needs an **Export contributor**. A derived copy is a table that repeats data another **Archive key** already carries (for example `topic_post`, a copy of the forum threads under `posts`), so it needs no contributor of its own.

### Member photos

**Photo gate**:
The one rule that decides whether a member's face may show: the stored avatar is visible only while the member's "Show your photo" setting is on, or when the viewer is the member themself.
_Avoid_: photo check

**Shown avatar value**:
The avatar a viewer is allowed to see for a member, or none. Every form of the avatar, such as the image address, the crop and the public copy, is built from it.

**Photo viewer**:
Who is looking at a member's face: `self` when the viewer is known to be the member, `others` for everyone else and for every surface that carries no viewer identity.
