# Fake News Detector — Local / Deploy Version

**Made by Aliii & Rocky Bhai**

Ye wohi Fake News Detector app hai jo tum apne computer par bhi chala sakte ho
aur internet par deploy bhi kar sakte ho.

## Quota khatam honay ka hal (zaroor parho)

Free API ki quota limited hoti hai — ye sach hai, koi bhi free cheez unlimited
nahi hoti. Lekin is version mein ye cheezein quota ko bohat dair tak chalati hain:

1. **Har provider ki multiple keys (auto-rotation):** `.env` mein har
   provider ki jitni chaho keys dal do, comma laga kar:
   `GEMINI_API_KEYS=key1,key2,key3`, `GROQ_API_KEYS=key1,key2`,
   `OPENROUTER_API_KEYS=key1,key2`, `CEREBRAS_API_KEYS=key1,key2`.
   Ek key ki quota khatam ho jaye (ya key error de) to backend **khud usi
   provider ki agli key select kar leta hai** — tumhein kuch nahi karna,
   user ko error nahi milta. Jo key khatam ho jaye wo 10 minute ke liye
   skip (cooldown) rehti hai, phir khud dobara try hoti hai; cooldown ka
   waqt `KEY_COOLDOWN_MINUTES` se badal sakte ho.
   Format yaad rakho: keys sirf comma se separate karo, **quotes ya spaces
   na lagao**, saari keys ek hi line mein hon. Purani single-key wali line
   (`GROQ_API_KEY=ek_key`) bhi chalti hai — aur agar us mein comma laga kar
   kai keys likh di hain (`GROQ_API_KEY=key1,key2`) to wo bhi khud alag
   alag keys ban jati hain, `.env` badalne ki zaroorat nahi.
2. **4 free providers, ek ke baad ek (fallback):** Ek provider ki saari
   keys khatam hon tab agla chalta hai: Gemini → Groq → OpenRouter →
   Cerebras. Har ek ki **apni alag free quota** hai.
   Matlab: **jitni zyada free keys dalo ge, utni zyada total quota.**
3. **Cache:** Same sawal/news 6 ghante ke andar dobara check ho to jawab cache se
   ata hai, API call hoti hi nahi — quota zero kharch.
4. **Per-visitor limit:** Ek visitor ek ghante mein 20 checks kar sakta hai
   (badal sakte ho). Is se koi ek banda saari quota zaya nahi kar sakta.

Phir bhi agar saare providers ki quota ek saath khatam ho jaye, app saaf message
degi ke thori der baad try karo — quota roz/per-minute khud refill hoti hai.

## Features

1. **Style Predictor** — news ka link ya text paste karo, "Likely Fake / Likely Real"
   badge, jawab ka paragraph aur sources milenge.
2. **Live Web Checking** — sawal poochho, live web se check karke chhota sa jawab
   aur sources milenge.
3. **Notification Check** — sirf PDF file attach karo (max 2 MB),
   ya text paste karo. Dusre file formats accept nahi hote. Agar file notification na ho to message ayega:
   "It is not notification you are sending wrong file".

## Free keys kahan se milengi (sab free, card nahi chahiye aam tor par)

| Provider | Key yahan se lo | Note |
|---|---|---|
| Gemini | https://aistudio.google.com/apikey | Live Google Search grounding ke saath, sab se pehle yehi chalta hai |
| Groq | https://console.groq.com | Bohat tez jawab, achi free quota |
| OpenRouter | https://openrouter.ai | Free models (naam ke akhir mein `:free`) |
| Cerebras | https://cloud.cerebras.ai | Free key, tez inference |

Kam az kam **ek** key lazmi hai. Behtar hai chaaron dal do — total quota
chaar guna ke qareeb ho jayegi. Model names `.env` se badal sakte ho; free
models aur limits waqt ke saath badalte rehte hain, agar koi model band ho jaye
to provider ki site par current free model dekh kar `.env` mein naam update kar do.

Jab Gemini jawab deta hai to sources Google Search se ate hain. Jab koi fallback
provider jawab deta hai to app halki si web search (DuckDuckGo) karke sources
aur taza context le leti hai; search fail ho jaye to jawab baghair sources ke
aa jata hai.

## Apne computer par chalana (step by step)

### Step 1: Node.js install karo
https://nodejs.org se **LTS** version download karke install karo.

```
node --version
```

### Step 2: Free keys lo
Upar wali table se kam az kam ek (behtar: chaaron) free key banao.

### Step 3: .env file banao
`.env.example` ki copy bana kar naam `.env` rakho, phir keys paste karo:

```
GEMINI_API_KEYS=pehli_key,dosri_key,teesri_key
GROQ_API_KEYS=pehli_key,dosri_key
OPENROUTER_API_KEYS=tumhari_key
CEREBRAS_API_KEYS=tumhari_key
```

- Windows: file copy karke naam `.env` kar do.
- Mac/Linux terminal: `cp .env.example .env`

### Step 4: Install aur start

```
npm install
npm start
```

Browser mein kholo: **http://localhost:3000** — band karne ke liye `Ctrl + C`.

## Internet par deploy karna

Kisi bhi Node hosting (Render, Railway, Fly.io waghera) par:

1. Ye folder GitHub par upload karo (`.env` file **upload na karo** — `.gitignore`
   mein pehle se hai).
2. Hosting par naya **Web Service** banao, start command: `npm start`.
3. Hosting ki **Environment Variables** settings mein keys dalo:
   `GEMINI_API_KEYS`, `GROQ_API_KEYS`, `OPENROUTER_API_KEYS`,
   `CEREBRAS_API_KEYS` (har provider ki saari keys comma laga kar ek hi
   line mein, jo jo hain). Chaaho to `RATE_LIMIT_PER_HOUR` aur `CACHE_TTL_HOURS` bhi.
4. Port ki fikar na karo — app host ka diya hua `PORT` khud use karti hai.

Deploy ke baad jo public link milega, wahan teeno features asal mein kaam
karenge — kyunke AI checking tumhari apni keys se chalegi.

## Settings (.env)

- `GEMINI_API_KEYS`, `GROQ_API_KEYS`, `OPENROUTER_API_KEYS`,
  `CEREBRAS_API_KEYS` — har provider ki saari keys, comma-separated
  (`key1,key2,key3`, quotes/spaces nahi). Ek ki quota khatam ho to backend
  khud usi provider ki agli key par chala jata hai. Purani single-key wali
  lines (`GEMINI_API_KEY`, `GROQ_API_KEY` waghera) bhi chalti hain — un mein
  comma laga kar kai keys likhi hon to wo bhi alag alag keys ban jati hain;
  plural + singular dono hon to keys mil jati hain, duplicate hat jati hai.
- `KEY_COOLDOWN_MINUTES` — khatam/error wali key kitne minute skip rahe,
  saare providers ke liye (default 10, `0` = band).
  Purana `GEMINI_KEY_COOLDOWN_MINUTES` bhi chal jata hai.
- `CACHE_TTL_HOURS` — same sawal kitne ghante cache rahe (default 6, `0` = band)
- `RATE_LIMIT_PER_HOUR` — ek visitor ke ghante bhar ke checks (default 20, `0` = band)
- `GEMINI_MODEL`, `GROQ_MODEL`, `OPENROUTER_MODEL`, `CEREBRAS_MODEL` — model badalna ho to
- `PORT` — local port (default 3000)

## Notes / haden (limitations)

- **Free quota:** Har provider ki limit hai. Chaar keys + cache + visitor limit
  ke saath aam use mein quota bohat dair chalti hai, lekin "kabhi khatam nahi
  hogi" wala wada koi nahi kar sakta. Sab khatam ho jayen to app saaf message
  degi aur quota refill honay par khud chal paregi.
- **Sources:** Gemini par Google Search se; fallback par Bing/DuckDuckGo search se.
  Kabhi sources na ayen to jawab phir bhi milega.
- **Scanned PDF:** Agar PDF sirf scanned image ho (andar text na ho) to app
  page ki image bana kar vision model (Groq `qwen/qwen3.8-27b`, phir Gemini,
  phir OpenRouter) se parhti hai; vision na chale to OCR (tesseract.js,
  English data bundled hai) se text nikalta hai. Pehli 3 pages parhi jati
  hain. Vision model band ho jaye to `.env` mein `GROQ_VISION_MODEL=` se
  naya naam likh sakte ho.
- **File format:** Feature 3 mein sirf **PDF** file chalti hai, max **2 MB**.
- Apni API keys kisi ke saath share na karo. `.env` file kabhi upload/share na karo.
- **Imandari wali note:** Keys sirf un projects/accounts se lo jin ke istemal
  ka tumhein haq hai. Sirf quota limit se bachne ke liye bohat saare accounts
  banana Google ki policy ke khilaf ho sakta hai — Google aisi keys ya
  accounts suspend kar sakta hai. Is liye keys ko hamesha ke liye guaranteed
  na samjho; backup providers (Groq/OpenRouter/Cerebras) isiliye lagaye hain.

## Folder mein kya hai

- `server.js` — backend (Express + 4 providers fallback + cache + rate limit)
- `public/index.html` — poori UI (HTML/CSS/JS, koi build step nahi)
- `.env.example` — keys wali file ka sample
- `package.json` — dependencies ki list

## Update note (v1.3.0)

- Feature 1 (Style Predictor) fix: ab link se asal headline/article text
  nikala jata hai (pehle page ke menus ja rahe thay, is liye har link
  "Likely Fake" aa raha tha). Mashhoor outlets ki reporting ko evidence ke
  saath judge kiya jata hai; page fetch na ho to app sach bata kar domain +
  search results se faisla karti hai.
- Feature 3 (Notification Check) fix: PDF parhne wali library update ki
  (pdf-parse v2). Purani library modern PDFs par error de deti thi, is liye
  file upload kaam nahi karta tha. Update ke baad `npm install` zaroor chalana.

## Update note (v1.4.0)

- Ab **har provider** (Gemini, Groq, OpenRouter, Cerebras) ki multiple keys
  chalti hain auto-rotation ke saath: `GROQ_API_KEYS=key1,key2,key3` waghera.
  Ek key fail/quota-khatam ho to backend khud usi provider ki agli key try
  karta hai, phir agla provider. Pehle sirf Gemini ki multiple keys chalti
  theen — Groq ki 2 keys ek line mein dalne se app 401 Invalid API Key de
  rahi thi kyunke dono keys ek hi lambi (ghalat) key ban kar ja rahi theen.
  Ab purani `.env` jaisi hai waisi hi chalegi: `GROQ_API_KEY=key1,key2`
  bhi khud do alag keys ban jayengi. Update ke baad `npm install` chalana
  hai (koi nayi library nahi ayi, lekin purani wali fresh ho jayegi).


## v1.5.0 — Sources aur accuracy fix

- **Ghalat sources khatam:** Pehle sirf Bing search hoti thi, aur Bing kuch
  jagahon se bilkul irrelevant results deta tha (masalan BBC ki khabar par
  Netflix wale pages). Ab DuckDuckGo, Bing, Mojeek aur Brave sab parallel
  try hote hain, har result query se match karke check hota hai, aur
  irrelevant results phenk diye jate hain. Relevant source na mile to koi
  source nahi dikhaya jata — ghalat source kabhi nahi.
- **Fresh jawab:** Price/rate jaisay sawalon mein maujooda mahina/saal
  search mein jor diya jata hai, aur model ko hidayat hai ke current facts
  sirf fresh search results se de, purani yaad se nahi. Latest figure
  confirm na ho to app imandari se keh degi.
- **Feature 1 accuracy:** BBC/Dawn/Reuters jaisay established outlet ke
  apne domain se successfully parhi gayi khabar ko junk sources ki wajah
  se fake nahi kaha jayega.
- **Feature 3 crash fix:** Kharab ya bari PDF par server band nahi hoga;
  saaf error message ayega aur app chalti rahegi.
- **Recommended (free):** https://tavily.com se free API key bana kar
  `.env` mein `TAVILY_API_KEY=` mein dal do. Is se live sources sab se
  reliable milte hain, kyunke search engines kabhi kabhi block kar dete
  hain. Key optional hai; baghair is ke bhi app chalti hai.

## v1.6.0 — Feature 1 balance + scanned PDF fix

- **Feature 1 balance:** v1.5 mein guard zyada sakht ho gaya tha, is liye
  sab kuch "Likely Real" aa raha tha. Ab verdict evidence par dono taraf
  jata hai: established outlet (BBC/Dawn) strong real signal hai lekin
  automatic nahi — agar relevant sources story ko contradict/debunk karen
  ya content sensational ho to "Likely Fake" hi ayega. Unknown domain,
  sensational daway aur matching coverage na ho to fake; doosre mashhoor
  outlets ki matching coverage ho to real. Paragraph mein deciding
  evidence likha ata hai.
- **Scanned PDF ab chalti hai:** Feature 3 mein scanned/image wali PDF
  (text layer na ho) par ab error nahi ata. App pehli 3 pages ki image
  bana kar vision model se parhti hai (Groq vision default
  `qwen/qwen3.8-27b`, `GROQ_VISION_MODEL` se badal sakte ho; phir Gemini
  aur OpenRouter vision), aur vision fail ho to OCR fallback hai.
  Irrelevant scanned file par wohi message: "It is not notification you
  are sending wrong file". Sirf PDF, max 2 MB, placeholder
  "Attach pdf file only" — sab waisa hi hai.
- **Update:** Nayi zip naye folder mein kholo, purani `.env` copy karo,
  `npm install` zaroor chalao (OCR libraries ayi hain, install thora
  bara hoga), phir `npm start`.

## v1.7.0 — Feature 1 style+live sources, chat clear, UI

- **Feature 1 mazeed enhance:** Link ya text ka faisla ab **dono** cheezon se
  hota hai — (A) writing **style/pattern** (sensational alfaaz, ALL CAPS,
  zyada !!!, emotional language, "sources say" jaisi vague sourcing, author/
  date na hona, clickbait headline vs body mismatch, grammar artifacts,
  "share before deleted" wali urgent appeal) aur (B) **live sources**
  (matching/contradicting coverage). Jawab ke paragraph mein dono ki wajah
  likhi ati hai. Known outlet automatic Real nahi — sources contradict karen
  ya style bohat sensational ho to Fake hi ayega.
- **Chat clear:** Dusre feature card par click karte hi purani chat khatam ho
  jati hai. Upar **+ New chat** button bhi hai, us se bhi chat saaf ho jati hai.
- **Footer:** "Made by Aliii & Rocky Bhai".
- **Prompt box:** Feature cards ke neeche, chat typing box ki tarah screen ke
  neeche chipka rehta hai; chat us ke upar scroll hoti hai.
- Feature 2 aur 3 waisay hi hain, unhein nahi chhera gaya.

## v1.8.1 — OCR backup ab Vercel par bhi

Scanned PDF ka OCR fallback ab Vercel par bhi chalta hai (pehle sirf
local tha). Vision model pehle try hota hai, fail ho to OCR text nikaal
kar check hota hai. Update karne ke liye nayi files GitHub par dal do,
Vercel khud dobara deploy kar dega.

## v1.8.0 — Vercel par deploy

App ab Vercel (serverless) ke liye tayyar hai. Local par `npm start`
waisa hi chalta hai.

### Vercel deploy steps

1. **GitHub par project dalo:** github.com par **Private** repository banao
   (naam: `fake-news-detector`) aur project ki files upload karo.
   `.env` file aur `node_modules` folder **bilkul upload nahi karne** —
   `.gitignore` mein ye pehle se band hain, keys sirf tumhare paas rahengi.
2. **Vercel par import karo:** vercel.com par GitHub se login karo,
   **Add New → Project**, apni `fake-news-detector` repository chuno.
   Framework Preset: **Other**. Build/Output settings khali chhor do
   (`vercel.json` sab sambhal lega).
3. **Environment Variables lagao** (Vercel project → Settings →
   Environment Variables). Apni `.env` wali har line yahan alag alag dalo:
   - `GEMINI_API_KEYS` = Gemini keys, comma se
   - `GROQ_API_KEYS` = Groq keys, comma se (ya `GROQ_API_KEY`)
   - `GROQ_MODEL` = `openai/gpt-oss-120b`
   - `TAVILY_API_KEY` = (optional, behtar sources ke liye)
   - OpenRouter/Cerebras keys hon to wo bhi isi tarah.
   Quotes ya spaces nahi lagane.
4. **Deploy** dabao. Kuch minute mein link mil jayega, jaise
   `fake-news-detector.vercel.app` — wohi live app hai.
5. Link khol kar teeno features test karo. Health check:
   `tumhara-link/api/health` par keys ki tadaad nazar ayegi.
6. Baad mein code badlo to GitHub par update kar do, Vercel khud
   dobara deploy kar dega. Env vars badlo to Vercel mein **Redeploy**
   karna hoga.

### Vercel free tier ki hadein (imandari se)

- Har check ek serverless function hai, max **60 seconds** (set kiya hai).
  Aam check is se pehle ho jata hai; bohat slow search/vision par kabhi
  timeout ho sakta hai.
- Scanned PDF Vercel par pehle **vision model** (Groq/Gemini/OpenRouter)
  se parhi jati hai, aur vision fail ho to **OCR backup bhi Vercel par
  chalta hai** (v1.8.1 se — OCR ki files function bundle mein shamil
  hain, cache `/tmp` mein banta hai). Vercel par OCR pehle 2 pages
  parhta hai taake 60 second ki had ke andar rahe; local par 3 pages.
- Cache, rate limit aur key-cooldown Vercel par har function instance ke
  apne hote hain (server band honay par bhool jate hain). Kaam phir bhi
  karte hain, bas local jitne pakkay nahi.
- Free tier ki bandwidth/function limits hain; aam istemal ke liye kaafi
  hain, bohat zyada visitors hon to limit aa sakti hai.
- API keys ki free quota wali had waisi hi hai — multiple keys ka
  rotation Vercel par bhi chalta hai.
