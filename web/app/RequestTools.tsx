'use client';
import { useEffect, useRef, useState } from 'react';
import { Camera, Mic, PencilLine, Trash2 } from 'lucide-react';

export async function resize(file: File) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 12000000)
    throw Error('Choose a JPG, PNG or WebP under 12 MB.');
  const source = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 840 / Math.max(source.width, source.height));
  canvas.width = Math.max(1, source.width * scale);
  canvas.height = Math.max(1, source.height * scale);
  canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
  source.close();
  const data = canvas.toDataURL('image/jpeg', 0.68);
  if (data.length > 280000) throw Error('Please crop the image and try again.');
  return data;
}

type Speech = {
  lang: string;
  start(): void;
  abort(): void;
  onresult: (e: { results: { transcript: string }[][] }) => void;
  onend: () => void;
  onerror: () => void;
};
export function RequestTools({
  photo,
  setPhoto,
  append,
  describe,
  language,
  setLanguage,
}: {
  photo: string;
  setPhoto: (v: string) => void;
  append: (v: string) => void;
  describe?: () => void;
  language: string;
  setLanguage: (v: string) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const speech = useRef<Speech | undefined>(undefined);
  const [drawing, draw] = useState(false);
  const [listening, listen] = useState(false);
  const [problem, error] = useState('');
  const dirty = useRef(false);
  useEffect(() => () => speech.current?.abort(), []);
  function voice() {
    error('');
    if (listening) {
      speech.current?.abort();
      return;
    }
    const api = window as Window & {
      SpeechRecognition?: new () => Speech;
      webkitSpeechRecognition?: new () => Speech;
    };
    const Recognition = api.SpeechRecognition || api.webkitSpeechRecognition;
    if (!Recognition) return error('Voice input is unavailable here. Try keyboard dictation.');
    const session = (speech.current = new Recognition());
    session.lang = language;
    session.onresult = (e) => append(e.results[0][0].transcript);
    session.onend = () => listen(false);
    session.onerror = () => {
      listen(false);
      error('No speech captured. Allow microphone access or type instead.');
    };
    try {
      session.start();
      listen(true);
    } catch {
      error('Microphone unavailable.');
    }
  }
  return (
    <div className="capture">
      <div className="row wrap">
        <button onClick={voice} aria-pressed={listening}>
          <Mic size={16} />
          {listening ? 'Stop' : 'Speak'}
        </button>
        <button onClick={() => file.current?.click()}>
          <Camera size={16} />
          Photo
        </button>
        <input
          hidden
          type="file"
          ref={file}
          accept="image/jpeg,image/png,image/webp"
          onChange={async (e) => {
            const selected = e.target.files?.[0];
            e.target.value = '';
            if (selected)
              try {
                setPhoto(await resize(selected));
                draw(false);
                error('');
              } catch (e) {
                error((e as Error).message);
              }
          }}
        />
        <button
          onClick={() => {
            draw(!drawing);
            dirty.current = false;
          }}
        >
          <PencilLine size={16} />
          {drawing ? 'Close' : 'Draw'}
        </button>
        <select aria-label="Request language" value={language} onChange={(e) => setLanguage(e.target.value)}>
          <option value="en-IN">English</option>
          <option value="hi-IN">हिन्दी</option>
          <option value="kn-IN">ಕನ್ನಡ</option>
        </select>
      </div>
      {drawing && (
        <>
          <canvas
            width="820"
            height="380"
            aria-label="Sketch your request"
            ref={canvas}
            onPointerDown={(e) => {
              const c = e.currentTarget,
                ctx = c.getContext('2d')!;
              c.setPointerCapture(e.pointerId);
              if (!dirty.current) {
                ctx.fillStyle = 'white';
                ctx.fillRect(0, 0, c.width, c.height);
              }
              ctx.lineWidth = 5;
              ctx.lineCap = 'round';
              ctx.strokeStyle = '#094d3a';
              ctx.beginPath();
              ctx.moveTo(
                (e.nativeEvent.offsetX * c.width) / c.clientWidth,
                (e.nativeEvent.offsetY * c.height) / c.clientHeight,
              );
            }}
            onPointerMove={(e) => {
              const c = e.currentTarget;
              if (!c.hasPointerCapture(e.pointerId)) return;
              const ctx = c.getContext('2d')!;
              ctx.lineTo(
                (e.nativeEvent.offsetX * c.width) / c.clientWidth,
                (e.nativeEvent.offsetY * c.height) / c.clientHeight,
              );
              ctx.stroke();
              dirty.current = true;
            }}
          />
          <div className="row">
            <button
              onClick={() => {
                if (dirty.current) {
                  setPhoto(canvas.current!.toDataURL('image/jpeg', 0.7));
                  draw(false);
                } else error('Draw something first.');
              }}
            >
              Attach sketch
            </button>
            <button
              onClick={() => {
                canvas.current!.width = 820;
                dirty.current = false;
              }}
            >
              Clear
            </button>
          </div>
        </>
      )}
      {photo && (
        <>
          <div className="row wrap">
            <img src={photo} alt="Request attachment" />
            {describe && <button onClick={describe}>Read with OpenAI</button>}
            <button onClick={() => setPhoto('')}>
              <Trash2 size={15} />
              Remove
            </button>
          </div>
          <small>Add a description. Your partner can see this image after accepting.</small>
        </>
      )}
      {problem && <small role="alert">{problem}</small>}
    </div>
  );
}
