import QRCode from 'qrcode';

/** QR code as Unicode block characters, ready to print in a terminal. */
export function renderQrTerminal(qr: string): Promise<string> {
  return QRCode.toString(qr, { type: 'terminal', small: true });
}

/** QR code as a `data:image/png;base64,...` URI, usable directly in an `<img src>`. */
export function renderQrDataUri(qr: string): Promise<string> {
  return QRCode.toDataURL(qr, { errorCorrectionLevel: 'L', margin: 2, width: 320 });
}
