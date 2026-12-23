import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import type { ThinkingMessage } from './types';
import { useStreamedText } from './use-streamed-text';

function EventReasoningNoteImpl({ message }: { readonly message: ThinkingMessage }): JSX.Element | null {
  const content = message.preview.trim() || message.summary.trim();
  const streaming = message.partial === true;
  const visible = useStreamedText(message.id, content, streaming);
  if (!content) return null;
  const long = content.length > 180 || content.includes('\n');
  return <article className={`code-reasoning__passage code-reasoning__passage--${long ? 'long' : 'short'}`}>
    <span className="code-reasoning__passage-label"><span className="code-reasoning__passage-mark" aria-hidden="true" />{streaming ? '正在思考' : '思考'}</span>
    {/* Live reasoning is revealed character by character. Parsing the whole
     *  growing note with react-markdown on every reveal frame re-parses and
     *  re-renders the complete document ~60 times a second (O(n²) work), which
     *  is the stutter users see on long thoughts. Keep the live passage plain;
     *  parse it once when the reasoning block settles. */}
    <div className="code-reasoning__passage-text">
      {streaming ? <span className="code-reasoning__stream-text">{visible}</span> : <ReactMarkdown>{visible}</ReactMarkdown>}
    </div>
  </article>;
}

// Keep historical Markdown stable while another note/tool receives stream deltas.
export const EventReasoningNote = memo(EventReasoningNoteImpl);
EventReasoningNote.displayName = 'EventReasoningNote';
