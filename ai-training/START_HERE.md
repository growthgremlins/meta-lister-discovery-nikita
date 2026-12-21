# Dreidas AI Training: start here (Mac)

You get two things that share the same training:

- **The AI Training Dashboard**: one page in your browser. Play the buyer, read the AI's reply, give it a thumbs up or
  down, rewrite it, and press **Test Again**.
- **The Dreidas AI Training Coach**: Claude, in the Claude desktop app, opened on this folder. Brainstorm, paste
  prompts, review your corrections, and ask it to change what the AI is taught.

Whatever you save in one shows up in the other on the same Mac.

> Status: set up and tested on a real Mac on 2026-11-12, end to end with the real AI model. If any step looks
> different on your Mac, send a screenshot to the engineering team.

---

## One-time setup (about 20 minutes, ideally with an engineer)

### 1. Get access to the repository
Ask the engineering team to add your GitHub account to **DREIDAS/meta-lister-platform** with **Read** access. If you
don't have a GitHub account yet, create one at github.com first.

### 2. Download the repository with GitHub Desktop
1. Install **GitHub Desktop** from desktop.github.com and sign in with your GitHub account.
2. Choose **File → Clone Repository**, pick **DREIDAS/meta-lister-platform**, keep the suggested folder
   (`Documents/GitHub/meta-lister-platform`) and click **Clone**.
3. Click **Current Branch** at the top and choose **main**.

Use GitHub Desktop rather than "Download ZIP" on the website; a ZIP download makes macOS block the setup files.

### 3. Run the setup (an engineer finishes this step with you)
1. In Finder, open **Documents → GitHub → meta-lister-platform → ai-training**.
2. Double-click **Setup AI Training.command**. If macOS says it can't check the file, right-click it, choose
   **Open**, then **Open** again.
3. A Terminal window installs what the training tools need, then asks how to connect the AI model. **The engineer
   handles this question.** You never need an API key.
4. Say yes to the Desktop shortcut. The dashboard opens in your browser when setup is done.

### 4. Set up Claude
1. Install the **Claude** desktop app from claude.ai/download and sign in with your own Claude account. Your plan
   needs Claude Code (Pro, Max, Team or Enterprise).
2. Open the **Code** tab.
3. Choose to work in a folder on your Mac and select **Documents → GitHub → meta-lister-platform → ai-training**.
   Pick the `ai-training` folder itself, not the `meta-lister-platform` folder above it. That is what makes Claude
   act as the Training Coach.
4. Say hello: *"Hi Coach, what can you help me with?"*

Claude asks for your approval before a permanent change, such as keeping a draft or replacing a category's
instructions. Approve it when it is what you asked for. If Claude ever asks permission to run anything other than
`./training`, choose **Deny** and tell the engineering team; day-to-day training never needs it.

---

## Every day

**Open the dashboard:** double-click **Open AI Training Dashboard** on your Desktop, or tell the Coach *"open the
dashboard"*.

**Run a test**
1. Pick a **Response category** at the top. **Free conversation** is the one that is not a category: pick it to run a
   whole chat start to finish, the way a real one wanders from "is it available" to price to financing to booking a
   visit. Pick a named category instead (for example, Price Objections) to drill one kind of answer.
2. Type a buyer message, for example *"What's your lowest price on this Tundra?"*, and press **Send**. Before the
   first message you also get a row of ready-made openers to click, the ones Marketplace offers real buyers; clicking
   one fills the box so you can change it before sending.
3. Under the AI's reply:
   - **Good** saves it as an approved example.
   - **Not good** records it. Add a short reason ("too pushy", "should ask about their trade"); without a reason
     the AI can't tell what to change, so nothing is learned from it.
   - **Edit Response** lets you rewrite the reply exactly as you would answer. This teaches the AI the most.
4. Press **Test Again**. The AI writes a fresh answer to the same message with everything you just taught it. Earlier
   answers stay underneath under "Earlier answers".

**What I'm noticing.** Once you have rewritten a few replies, the dashboard looks across all of them and tells you
what you keep fixing — "you always ask when they're hoping to buy" — and offers wording you can adopt. A blue bar
appears at the top when it has something; **Show me** opens it. **Add as a draft** puts the rule into a category's
instructions as a draft, so you test it before anything becomes permanent, and **Not a pattern** waves it away
without touching the rewrites behind it. You can also open **Instructions & documents** and press **Look for
patterns** whenever you want.

**New Test** starts a fresh conversation. **+ New category** adds your own category: give it a name and, if you like,
what you want the AI to accomplish. **Instructions & documents** shows (and lets you edit) what the AI is taught for
the category, and lets you add reference documents (.txt, .md, .docx, .pdf). The paperclip next to the message box
adds a document too.

**Talk to the Coach** (Claude, Code tab, `ai-training` folder). Things you can say:
- "I want the AI to sound less robotic."
- "Here's a prompt I made in ChatGPT. Apply it to Price Objections and let me test it."
- "Look at the corrections I've made and tell me what patterns you notice."
- "Show me what we're currently teaching the AI about financing."
- "Add a new category for customers comparing our vehicles against competitors."
- "I put a sales script in the documents folder. Use it as a reference for Price Objections."

When the Coach tries something for you, it loads it as a **draft**. The dashboard shows a yellow banner, and tests use
the draft until you press **Keep as permanent** or **Discard draft** (or tell the Coach). The Coach asks before it
makes anything permanent.

---

## Good to know
- **This is a practice area only.** Nothing here messages real customers or touches Facebook Marketplace,
  GoHighLevel, listings or appointments, and nothing you try here goes live by itself. The vehicles and the
  dealership in tests are made up.
- **The AI isn't retrained.** Each reply is written fresh from the category's instructions plus your best-matching
  rewrites, approvals and reasons. That's why Test Again shows the effect straight away.
- **Your corrections carry across categories.** A rewrite you save anywhere can be used anywhere it fits, so you are
  teaching one AI, not seven. The written instructions stay with their own category: editing Price Objections still
  never touches Financing Questions.
- **Your training stays on this Mac**, in your user Library folder. It survives closing everything and restarting
  the Mac. It is **not** in GitHub, and another computer does not see it. To share it with the engineers, ask the
  Coach to "export the training for the engineers".
- **Getting updates:** in GitHub Desktop click **Fetch origin**, then **Pull**. Your training data is not affected.

## If something goes wrong
- **"AI testing unavailable" in red:** the AI model connection needs attention. Tell the engineering team; your
  training data is safe.
- **The dashboard page says to use the launcher:** open it with the Desktop shortcut or ask the Coach.
- **The Coach doesn't act like the Training Coach:** check that the Code tab is opened on the `ai-training` folder.
- Anything else: ask the Coach what happened, or send a screenshot to the engineering team.
