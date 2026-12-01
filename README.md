# GABUT — Telegram Bot RDP Installer + Multi Payment Gateway

Fork dari `BOTRDP` dengan tambahan support **Payment Gateway self-hosted (OrderKuota via PG-Donn-)**.

## Fitur

- Install RDP di VPS
- Order VPS / RDP / Cloud9 / Fastpanel (auto-deploy DigitalOcean / Linode / AWS)
- Shop produk digital
- Renter (bot rental)
- Multi payment gateway:
  - **OrderKuota** (self-hosted, tanpa fee pihak ketiga) — **NEW**
  - Pakasir
  - DompetX
  - Valqenix (QRIS)
  - TokoPay (QRIS)
  - Paydisini (QRIS)
  - **AfpediaPay** (QRIS, QR Midtrans + webhook) — **NEW**
  - Crypto USDT (Binance Personal API, BEP20)
- Withdraw ke rekening bank (via Atlantic H2H)

## Instalasi Cepat

```bash
git clone https://github.com/tdede914-creator/GABUT.git
cd GABUT
npm install
cp envrdpbot.txt .env
# edit .env sesuai kebutuhan
node src/index.js
```

## Payment Gateway

Pilih dengan env `PAYMENT_GATEWAY`:
- `orderkuota` — self-hosted, butuh [PG-Donn-](https://github.com/tdede914-creator/PG-Donn-) jalan di VPS
- `pakasir` — bayar per transaksi ke Pakasir
- `dompetx` — bayar per transaksi ke DompetX
- `valqenix` — QRIS via Valqenix
- `tokopay` — QRIS via TokoPay
- `paydisini` — QRIS via Paydisini
- `afpediapay` — QRIS via AfpediaPay (QR Midtrans), dengan webhook otomatis

### Setup AfpediaPay

1. Buat API key merchant di dashboard AfpediaPay (scope `payments:write` + `payments:read`).
2. Isi env di bot:
   ```env
   PAYMENT_GATEWAY=afpediapay
   AFPEDIAPAY_API_KEY=sk_live_xxx
   AFPEDIAPAY_BASE_URL=https://api.afpedia.id/api/v1
   AFPEDIAPAY_WEBHOOK_SECRET=whsec_xxx   # dari Dashboard -> Webhook
   ```
3. (Opsional, disarankan) Daftarkan Webhook URL di dashboard AfpediaPay ke
   `https://DOMAIN-ANDA/webhooks/afpediapay` supaya pembayaran lunas diproses
   otomatis tanpa polling. Pastikan `src/webhookServer.js` / `web/server.js` jalan
   dan dapat diakses publik.

### Setup OrderKuota (recommended)

Lihat [README-ORDERKUOTA.md](README-ORDERKUOTA.md) untuk panduan lengkap.

Ringkasnya:
1. Deploy [PG-Donn-](https://github.com/tdede914-creator/PG-Donn-) di VPS
2. Setup provider OrderKuota di dashboard PG (login pakai OTP)
3. Bikin API Key di dashboard PG
4. Isi 4 env di bot:
   ```env
   PAYMENT_GATEWAY=orderkuota
   ORDERKUOTA_PG_URL=http://IP-VPS-PG:3000
   ORDERKUOTA_PG_API_KEY=pk_xxx
   ORDERKUOTA_PG_SECRET=sk_xxx
   ORDERKUOTA_CALLBACK_URL=http://IP-VPS-BOT:3001/orderkuota/webhook
   ```
5. Jalankan bot + webhook receiver:
   ```bash
   pm2 start src/index.js --name gabut-bot
   pm2 start src/webhookServer.js --name gabut-webhook
   pm2 save
   ```

## Attribution

- Original bot code by [tdede914-creator/BOTRDP](https://github.com/tdede914-creator/BOTRDP).
- OrderKuota integration via [PG-Donn-](https://github.com/tdede914-creator/PG-Donn-) which ports [tdede914-creator/orderkuota-api](https://github.com/tdede914-creator/orderkuota-api) (fork of `yuf1dev/orderkuota-api`, MIT).

## License

Same as upstream BOTRDP.
