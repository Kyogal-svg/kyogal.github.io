# LM Auditoria EAN — PWA Móvel (MVP)

Aplicação web progressiva (PWA) independente do monolito Desktop, focada em operação offline no celular para leitura de códigos de barras, consulta LM ↔ EAN e registro de auditoria em gôndola.

## O que está incluído
- **Leitura pela câmera:** usa `BarcodeDetector` nativo (`ean_13`, `ean_8`, `upc_a`, `qr_code`) quando suportado pelo navegador em contexto seguro (`https://` ou `localhost`).
- **Busca manual / leitor USB-Bluetooth:** campo com validação de dígito verificador GTIN/EAN e busca local.
- **Catálogo offline (`IndexedDB`):** importação de CSV (`lm, ean, descricao`) ou JSON, preservando zeros à esquerda.
- **Fila de auditoria offline:** registra cada leitura com UUID, timestamp, loja informada pelo operador, código bruto/normalizado, match no catálogo e observação opcional, com exportação segura para CSV e JSON.
- **Service Worker (`sw.js`) e Manifesto (`manifest.webmanifest`):** cacheia o app shell para uso sem internet.

## Como testar localmente
Para liberar a câmera no Android, sirva a pasta via **HTTPS** (ou `http://localhost` via `adb reverse` / servidor local):

```powershell
python -m http.server 8080 --directory pwa-ean
```
