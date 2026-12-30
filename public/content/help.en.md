<!-- SeraVault in-app Help. Rendered by src/pages/HelpPage.tsx, which
     splits this file into a searchable nav by H2 (##) sections and
     H3 (###) subsections. No manual table of contents needed. -->

## Adding Content

All content is encrypted on your device before it's stored. No one — including SeraVault — can read your files.

### Uploading Files

1. Click the **+** button (bottom-right corner) and select **Upload Files**
2. Choose one or more files from your device
3. Files are encrypted automatically before upload

You can also right-click anywhere in the sidebar's **All Files** area to upload.

### Creating a Form

Forms are structured records — great for passwords, IDs, bank accounts, and anything else with labelled fields.

1. Click **+** → **New Form**
2. The template picker opens — choose a built-in template or one of your own, or skip it to start blank
3. Fill in your fields and click **Save**

### Starting a Chat

Chats let you exchange encrypted messages and files with your contacts.

1. Click **+** → **New Chat**
2. Select one or more contacts to include
3. Type your message or attach a file

### Creating Folders

1. Click **+** → **New Folder**, or right-click a folder in the sidebar and choose **New Folder**
2. Name your folder and press **Enter**

---

## Organizing Your Vault

### Folders

The sidebar shows your folder tree. Click any folder to open it. Folders with subfolders have an expand arrow — click it to reveal them without navigating away.

### Moving Files and Folders

Drag any file or folder from the main content area and drop it onto a folder in the sidebar. You can also **Cut** an item and **Paste** it into a folder (see below).

### Cut, Copy & Paste

Right-click any file or folder to access Cut and Copy. Then navigate to the destination folder and right-click the sidebar background (or a folder in the sidebar) to Paste.

- **Cut** moves the item to the destination
- **Copy** creates a re-encrypted copy for the destination

### Favorites

Click the star icon on any file to mark it as a favorite. Access all favorites from **Favorites** in the sidebar. Favorites are private — they're only visible to you.

### Tags

Add tags to files to group them across folders. Filter your vault by tag using the tag panel on the left. Tags are encrypted and only visible to you.

### Recent Files

**Recents** in the sidebar shows the files you've opened most recently, sorted by last access time.

### Searching

Use the search bar at the top of the file list to filter by name within the current folder. For a global search across all your files, use the global search in the top bar.

### Renaming

Right-click a file or folder and select **Rename**. Your personal name is encrypted — only you see it, even for shared files.

### Archive & Delete

**To archive:**
1. Right-click the item → **Archive**
2. It moves to **Archive** in the sidebar and disappears from your main vault

**To restore:**
1. Open **Archive** in the sidebar
2. Right-click the item → **Restore**

**To permanently delete:**
1. Open **Archive** in the sidebar
2. Right-click the item → **Delete**
3. Confirm — this cannot be undone

> Files must be archived before they can be permanently deleted. This prevents accidents.

---

## Form Templates

Templates give your forms a consistent structure so you don't start from scratch each time.

### Built-in Templates

SeraVault includes ready-made templates for common vault items:

| Category | Templates |
|---|---|
| Credentials | Password, Passkey |
| Finance | Credit Card, Bank Account, Crypto Wallet |
| Identity | Personal ID, Passport, Driver's License, Social Security |
| Insurance | Health, Auto, Home/Renters, Life |
| Medical | Medical Record, Prescription, Vaccination Record |
| Property | Vehicle, Real Estate |
| Network | Wi-Fi Network |
| Legal & Work | Legal Document, Software License, Tax Document, Employment Record |
| Other | Emergency Contact, Custom |

### Creating Personal Templates

**From the form dialog:**
1. Click **+** → **New Form**
2. Go to the **Personal** tab
3. Click **Create Template** (top right) or **Create Your First Template**
4. Give the template a name, description, category, and icon
5. Add fields with **+ Add Field** — available types: text, number, date, password, email, URL, phone, textarea, checkbox
6. Mark sensitive fields as **Sensitive** to mask them by default
7. **Save Template**

**From the Templates page:**
1. Click **Templates** in the sidebar
2. Click **New Template** and follow the same steps

### Managing Templates

- **Edit or delete** templates from the Templates page
- Your personal templates appear in the **Personal** tab of the form dialog
- All template content — field names, descriptions, structure — is encrypted

---

## Contacts

You can only share files with people in your contacts. Both of you must accept the connection before sharing is possible.

### Adding a Contact

**If they already have a SeraVault account:**
1. Click **Contacts** in the sidebar → **Add Contact**
2. Enter their email address and an optional message
3. Click **Send Request**

They'll see your request in their **Requests** tab. Once they accept, you're connected.

**If they don't have an account yet:**
1. Follow the same steps and enter their email
2. SeraVault will open your email app with a pre-filled invitation
3. When they sign up using your link, you're automatically connected

Requests expire after 30 days if not accepted.

### Accepting a Request

1. Click **Contacts** → **Requests** tab
2. Click ✓ to accept or ✗ to decline

### Managing Contacts

- Search contacts by name or email from the Contacts page
- Use the menu on any contact to remove or block them

---

## Sharing

All shared content is re-encrypted for each recipient — only they can decrypt it.

### Sharing Files or Folders

1. Right-click the file or folder → **Share**
2. Under **Permission for new people**, choose what they can do: **Read only**, **Can edit**, or **Full control** (see [Permission Levels](#permission-levels) below)
3. Select which contacts to share with
4. Each recipient can now open the item from their **Shared with Me** view

Sharing a folder shares everything inside it — every file and subfolder — at the same permission level.

### Permission Levels

When you share something, you decide how much each person can do. There are three levels, plus you (the owner):

| Level | Can view | Can edit | Can re-share | Can delete |
| --- | :---: | :---: | :---: | :---: |
| **Read only** | ✅ | — | — | — |
| **Can edit** | ✅ | ✅ | — | — |
| **Full control** | ✅ | ✅ | ✅ (read-only) | — |
| **Owner** (you) | ✅ | ✅ | ✅ (any level) | ✅ |

- **Read only** — the person can open and read the item, but can't change it, share it, or delete it.
- **Can edit** — they can also change the contents. They still can't share it with anyone else or delete it.
- **Full control** — they can do everything an editor can, plus share the item with other people. Note: someone with full control can only share it **read-only** — only you, the owner, can grant edit or full control to others.
- **Owner** — you keep every ability, including the only power to **delete** the item outright and to **transfer ownership**.

A person you shared with before this feature existed starts at **Read only**. Open **Share** and raise their level whenever you like.

> **Good to know:** "Read only" reliably prevents someone from changing your file on the server. Because the file is encrypted specifically for them so they can read it, a determined reader could still keep their own copy of what they've already seen — the same as any file you hand to someone. Permission levels fully control editing, sharing, and deleting.

### Changing Someone's Permission

Only the **owner** can change permission levels.

1. Right-click the shared item → **Share**
2. Open the **Current** tab to see everyone it's shared with and their level
3. Use the dropdown next to a person to set them to **Read only**, **Can edit**, or **Full control**

The change takes effect immediately.

### Transferring Ownership

The owner can hand ownership to someone else — for example, when a document should now "belong" to a teammate.

1. Right-click the item → **Share** → **Current** tab
2. Click the **Transfer ownership** icon next to the person
3. Confirm

The other person becomes the owner (they can now delete it and manage sharing). You keep **Full control**, so you don't lose access. Only the owner can delete an item or transfer it, so choose carefully.

### Sharing Forms

Open a form, then click the **Share** button in the form toolbar. Select contacts to share with.

### Shared with Me

Click **Shared** in the sidebar to see all files others have shared with you.

### Chat Attachments

Inside a chat conversation, click the attachment icon to send a file. The file is encrypted for all participants in the conversation.

---

## Security

### How Encryption Works

Every file is encrypted on your device using your private key before it's uploaded. When you share a file, it's re-encrypted specifically for the recipient using their public key. The server only ever sees encrypted data — not your files, form values, folder names, or tags.

Your passphrase is never stored anywhere. It's used locally to unlock your private key, which stays on your device.

### Post-Quantum Protection

SeraVault uses **ML-KEM-768** (NIST-standardized post-quantum cryptography) for key encapsulation. This protects your data against future quantum computer attacks — not just today's threats.

### Browser Extensions

An honest limitation every web-delivered encryption product shares: a browser
extension with access to this site can read what you type (including your
passphrase) and see decrypted content as it's displayed. No website can prevent
this — extensions run with more privilege than the page.

The practical defense is a **dedicated browser profile with no extensions**,
used only for SeraVault. Extensions install per profile, so a clean profile is
a clean room — and it's still a full browser, so every unlock method works:
security keys, synced passkeys, and phone-via-QR. Install SeraVault as an app
from that profile and it gets its own window and icon.

This matters most when you **create your account** — that's when your keys are
generated. And treat any extension with "access to all sites" in your everyday
profile as able to read anything you decrypt there.

---

## Profile & Key Management

Access your profile by clicking your avatar or name at the bottom of the sidebar.

### Passphrase

Your passphrase is the master key to your vault. It unlocks your private key each time you log in.

- **Change your passphrase** from Profile → Security tab
- There is no "forgot passphrase" — if you lose it and have no backup, your encrypted data cannot be recovered
- Write your passphrase down and store it somewhere safe offline

### Ways to Unlock

Besides your passphrase, you can add faster ways to unlock — your fingerprint or
face, your phone, or a security key. Manage them all under
**Profile → Security tab → Ways to Unlock**.

Click **Add unlock method** and your browser asks how you want to unlock:

- **This device** — fingerprint, face scan, or your device PIN. Fast, but it
  works only on the device you set it up on.
- **Your phone** — your browser shows a QR code; scan it with your phone and its
  fingerprint or face unlock finishes the job. This is the option that works on a
  computer you have not set up before.
- **A security key** — a YubiKey or similar USB/NFC key. Also works on any
  computer.

Each entry in the list shows where it works, and whether it lives inside an
account you must stay signed in to (such as Google Password Manager or iCloud
Keychain). Use **Test unlock now** to check one really works without changing
anything.

**About the PIN prompt.** If your browser or device asks for a PIN and you have
never set one up, it is asking you to *create* one — not to type an existing
password. Write down whatever you enter: you will need it every time, and
SeraVault cannot look it up or reset it.

**Removing a method.** Each entry has its own Remove button. Supply your
passphrase when asked and SeraVault re-secures the vault, so the removed method
truly cannot open it again. Without the passphrase the method is still removed,
but that stronger guarantee is skipped. If you have several methods registered
on other devices, re-securing may be skipped anyway — SeraVault will say so
rather than claim otherwise.

Your passphrase always works, on every device, and cannot be removed here. Keep
it safe: everything else is a shortcut on top of it.

### Exporting & Importing Your Key

**Export your private key** — a critical backup step:
1. Go to **Profile → Data & Backups**
2. Click **Download Recovery Key**
3. Store the file somewhere secure and offline — not in cloud storage

**Import a key** to recover access on a new device or after losing your passphrase:
1. Go to **Profile → Data & Backups**
2. Click **Import Private Key** and select your backup file

> Your exported key file contains your private key, but it is **encrypted with the passphrase you provide during export**. It is safe to store digitally, though offline storage is still recommended. Treat this file like a physical house key — keep it safe and never share it.

### Notifications

Enable push notifications from **Profile → Preferences** to be alerted when:
- A contact request arrives
- Someone shares a file with you
- A chat message arrives

### Account & Data

From **Profile → Data & Backups** you can:
- **Export all your data** as a local backup
- **Import from another password manager** (JSON format)

From **Profile → Security** you can:
- **Delete your account** permanently — this removes all your data from SeraVault's servers

---

## Tips & Shortcuts

- **Right-click folders** in the sidebar to create subfolders, paste, upload, create forms, or start chats — no need to use the FAB
- **Hover over a folder** in the sidebar before clicking to preload it instantly
- **Drag files** from the main area onto sidebar folders to move them
- **Multi-select** files in list view to cut, copy, or archive in bulk
- **Tags + filter** is a powerful alternative to deep folder hierarchies
- The **Recents** view is useful after a session break to get back to what you were working on
- If SeraVault has an update available, a notification bar will appear — you choose when to apply it
- Import progress for large batches continues even if you navigate to a different section

