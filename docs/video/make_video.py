#!/usr/bin/env python3
"""Builds docs/video/brood-demo.mp4 (+ .srt) from the real run logs and a dashboard screenshot.

Every number and line shown on screen is copied from docs/live-*.txt, which are the logs of the real testnet runs.
The video is NARRATED SLIDES of those logs and the live dashboard, not a screen recording of one continuous run
(the breach run alone takes 17 minutes). It says so in its first and last scenes.

Needs macOS `say`, ffmpeg and ImageMagick. Run from anywhere: python3 docs/video/make_video.py
"""
import json, os, subprocess, shutil, textwrap

HERE = os.path.dirname(os.path.abspath(__file__))
B = os.path.join(HERE, 'build')
os.makedirs(B, exist_ok=True)
FONT = '/System/Library/Fonts/Menlo.ttc'
SANS = '/System/Library/Fonts/Helvetica.ttc'
VOICE = 'Samantha'
RATE = '172'
BG = '#0b1020'


def run(*a):
    subprocess.run(list(a), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def dur(path):
    out = subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path])
    return float(out.strip())


# (title, kind, body, sentences)  kind: 'text' | 'log' | 'dash'
SCENES = [
    ('Brood', 'text',
     ['It builds it. It proves it.', 'It backs it. And it buries it.', '',
      'An autonomous agent economy on Hedera testnet.', 'Testnet only. No real money.'],
     ['This is Brood, an autonomous agent economy on Hedera testnet.',
      'It builds a paid data service on request, proves it against hidden tests, backs it with real collateral, and buries it when it breaks.',
      'Everything you will see comes from real runs on testnet today. These are narrated slides of the run logs, not one continuous recording, because the breach run alone takes seventeen minutes.']),
    ('Two agents, one rule', 'text',
     ['FOUNDRY  (Hedera: Most Profitable Agent)',
      '  quotes, builds, red-teams, repairs, examines, sells per call over x402',
      '',
      'UNDERWRITER  (Hedera: Smartest DeFi Agent)',
      '  prices a warranty, holds HBAR collateral in a vault contract, defends it',
      '',
      'Models propose. A deterministic kernel disposes.',
      'A model never moves funds.'],
     ['Two agents with separate accounts, keys and ledgers.',
      'The Foundry quotes, builds, attacks, repairs and examines a service, then sells it per call over x402.',
      'The Underwriter prices a warranty and holds the collateral in a vault smart contract.',
      'Models propose, a deterministic kernel disposes, and a model never moves funds.']),
    ('Live run: quote, exam, paid sale', 'log',
     ['service e380fa3c... quoted: income 2000000 meets the threshold 800160',
      '   (cost 666800 plus 2000 bps margin)',
      'exam: revealing the hidden cases (attempt 2)',
      'exam passed',
      'activation paid: 1000000 tinybars to 0.0.11748366',
      '  settlement 0.0.7162784@1796556136.683237746',
      'call paid: 50000 tinybars to 0.0.11748366',
      '  settlement 0.0.7162784@1796556147.340336222',
      'answer: {"account":"0.0.3","balance":202099146972747}',
      '',
      'source: docs/live-e2e-run.txt'],
     ['A buyer asks for a service. The Foundry only quotes when income beats cost plus a margin.',
      'The service must pass hidden test cases the builder never sees.',
      'Then the buyer pays over x402, settled through the facilitator on Hedera, and gets a live answer.']),
    ('Live run: the warranty is on-chain', 'log',
     ['after the first retest: state=alive',
      'published 6 messages to topic 0.0.11748429      (Foundry, HCS)',
      'published 9 messages to topic 0.0.11748433      (Underwriter, HCS)',
      'ENS svc-e380fa3ccf30.brood.eth: HTTP 200 ... "health":"alive","cover":{"status":"covered"}',
      '',
      'foundry:     missing=[] unmatched=[]',
      'underwriter: missing=[] unmatched=[]',
      'vault:       missing=[] unmatched=[]',
      '',
      'source: docs/live-e2e-run.txt'],
     ['Before the service goes live, the Underwriter issues a cover on chain, and the service is retested while it is on sale.',
      'Both agents publish their books to Hedera Consensus Service, and all three ledgers reconcile against the mirror node with nothing missing.']),
    ('Live run: break the source, get paid', 'log',
     ['after the first retest: state=alive',
      'source broken; waiting 900 s for the next retest',
      'after the second retest: state=quarantined',
      'waiting 60 s to confirm',
      'after the confirmation: state=retired',
      '',
      'out payout 994565 tinybars internal 0.0.11734484@1796557460.528101924',
      'ENS svc-34ad9a448f57.brood.eth: HTTP 410  "revoked":true',
      '',
      'foundry / underwriter / vault: missing=[] unmatched=[]',
      'source: docs/live-breach-run.txt'],
     ['Now we break the data source on purpose.',
      'The next retest fails and the service is quarantined. A minute later the same cases fail again, so the examiner signs a breach.',
      'The vault pays the buyer nine hundred ninety four thousand tinybars from the Underwriter collateral, the service is retired, and its ENS name is revoked.']),
    ('Live run: the Underwriter defends the vault', 'log',
     ['2. deposit 0.8 HBAR: below the 0.9 HBAR (120 %) target',
      '3. issue a cover worth half an HBAR to the buyer',
      '   before: balance=80000000 required=74999986  ratio=10666 bps (target 12000)',
      '',
      '4. run the defense (the app\'s own defendVault, model picks, rule fallback)',
      '   decision: top_up chosenBy=model deposit=9999984 tinybars',
      '   reason: deposit covers the shortfall, 12000 bps (120 %)',
      '',
      '5. check it on the mirror node',
      '   after: balance=89999984 required=74999986  ratio=12000 bps',
      '',
      'source: docs/live-defense-model-run.txt'],
     ['The Underwriter also defends its collateral.',
      'We under-funded a throwaway vault to one hundred six percent of what its cover requires, against a one hundred twenty percent target.',
      'The same defense code the app runs asked the model, which chose the top-up from the actions the hard caps allow, and the mirror node confirms the vault is back at exactly one hundred twenty percent.']),
    ('The dashboard', 'dash', [],
     ['This is the live dashboard served by the gateway.',
      'The price shock replay is clearly labelled simulated. The agent had zero breaches against the baseline two, but it sold fewer covers, and the page says so.',
      'The ENS column is labelled a local projection, not on chain, with retired services revoked.']),
    ('Honest limits', 'text',
     ['- We run the Examiner and the Underwriter; payouts need our examiner key.',
      '- A retest proves a service broken only if its past changes (pinned replay).',
      '- External revenue is 0 in e2e runs (own buyer = internal). One purchase',
      '  from a second team-made account booked 3.65M tinybars as external:',
      '  not an independent customer.',
      '- Measured: at 150,000 per call the Foundry LOSES about 1.5M tinybars to',
      '  network fees (8 calls). Break-even is roughly 341,000 per call.',
      '- A model picks the defense action among guardrail-allowed ones (one live:',
      '  a top-up); rules cap and execute. No swap.',
      '- ENS is a local projection, not on-chain. Not claimed as on-chain.',
      '- Defense top-up ran live twice (rules, then model) on throwaway vaults.',
      '',
      'github.com/vmmuthu31/brood'],
     ['Here are the honest limits.',
      'We run the examiner and the underwriter. External revenue is zero in the end to end runs, because our own buyer is internal. One purchase from a second account we created booked three point six five million tinybars as external, which shows the ledger works but is not an independent customer.',
      'We also measured profitability: eight more paid calls brought in one point two million tinybars but cost two point seven million in network fees, so at that price the Foundry loses money. Break even is roughly three hundred forty one thousand tinybars per call.',
      'In the defense a model picks only among actions the guardrails allow, with a rule based fallback; there is no swap. ENS is a local projection and not claimed as on chain, and the top-up has run live once.',
      'That is Brood. It builds it, proves it, backs it, and buries it. The code and all run logs are in the repository.']),
]


def scene_image(idx, title, kind, body, path):
    if kind == 'dash':
        run('magick', os.path.join(B, 'dash.png'), path)
        return
    run('magick', '-size', '1920x1080', f'xc:{BG}', path)
    run('magick', path, '-font', SANS, '-pointsize', '60', '-fill', '#7dd3fc', '-gravity', 'NorthWest',
        '-annotate', '+110+80', title, path)
    if kind == 'log':
        run('magick', path, '-fill', '#0f172a', '-draw', 'roundrectangle 90,200 1830,880 18,18', path)
        font, size, color, y = FONT, '31', '#e2e8f0', 235
    else:
        font, size, color, y = FONT, '38', '#e2e8f0', 230
    text = '\n'.join(body).replace('%', '%%')
    run('magick', path, '-font', font, '-pointsize', size, '-fill', color, '-gravity', 'NorthWest',
        '-annotate', f'+130+{y}', text, path)


def with_caption(src, sentence, out):
    cap = os.path.join(B, 'cap.png')
    wrapped = textwrap.fill(sentence, 78)
    run('magick', '-background', '#000000d0', '-fill', 'white', '-font', SANS, '-pointsize', '44',
        '-gravity', 'center', f'label:{wrapped}', '-bordercolor', '#000000d0', '-border', '24x14', cap)
    run('magick', src, cap, '-gravity', 'South', '-geometry', '+0+40', '-composite', out)


clips, srt, t = [], [], 0.0
n = 0
for si, (title, kind, body, sentences) in enumerate(SCENES):
    base = os.path.join(B, f'scene{si}.png')
    scene_image(si, title, kind, body, base)
    for sent in sentences:
        n += 1
        aiff, png, mp4 = (os.path.join(B, f'{n:02d}.{e}') for e in ('aiff', 'png', 'mp4'))
        run('say', '-v', VOICE, '-r', RATE, '-o', aiff, sent)
        d = dur(aiff) + 0.45
        with_caption(base, sent, png)
        run('ffmpeg', '-y', '-loop', '1', '-framerate', '30', '-i', png, '-i', aiff, '-af', 'apad=pad_dur=0.45',
            '-t', f'{d:.3f}', '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30',
            '-c:a', 'aac', '-ar', '44100', '-ac', '2', mp4)
        clips.append(mp4)
        ts = lambda x: f'{int(x // 3600):02d}:{int(x % 3600 // 60):02d}:{int(x % 60):02d},{int(x % 1 * 1000):03d}'
        srt.append(f'{len(srt) + 1}\n{ts(t)} --> {ts(t + d - 0.05)}\n{sent}\n')
        t += d

lst = os.path.join(B, 'list.txt')
with open(lst, 'w') as f:
    f.writelines(f"file '{c}'\n" for c in clips)
out = os.path.join(HERE, 'brood-demo.mp4')
run('ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', out)
with open(os.path.join(HERE, 'brood-demo.srt'), 'w') as f:
    f.write('\n'.join(srt))
print(f'wrote {out}: {t:.1f} s, {len(clips)} clips')
