import { useState } from 'react';
import { ApiError, developerDocsApi, DEVELOPER_API_BASE } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { Icon } from '../lib/Icon';
import { toast } from '../lib/toast';

// Shared by the API and webhook documentation in Espace client > Développeurs.

/** `backticks` → <code>, {{BASE}} → this server's API address, newlines → line breaks. */
export function RichText({ text }: { text: string }) {
  const lines = text.split('{{BASE}}').join(DEVELOPER_API_BASE).split('\n');
  return (
    <>
      {lines.map((line, li) => (
        <span key={li}>
          {li > 0 && <br />}
          {line.split('`').map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : <span key={i}>{part}</span>))}
        </span>
      ))}
    </>
  );
}

export function DownloadDocsButton({ className = 'btn-secondary' }: { className?: string }) {
  const { accessToken } = useAuth();
  const [busy, setBusy] = useState(false);
  async function download() {
    if (!accessToken) return;
    setBusy(true);
    try {
      const blob = await developerDocsApi.pdf(accessToken);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'stockily-api-v1.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Téléchargement impossible.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" className={className} onClick={download} disabled={busy}>
      <Icon name="download" size={15} /> {busy ? 'Préparation…' : 'Télécharger en PDF'}
    </button>
  );
}

