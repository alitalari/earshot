// Minimal reference UI for the useVoice hook. Unstyled on purpose — copy it into
// your app and style to taste. Shows the whole surface: Join/Leave, Mute, and an
// output-volume slider (hidden on mobile, where the hardware buttons are used).
import { useVoice, IS_MOBILE } from './useVoice'

export function VoiceControls({
  enabled,
  requestVoiceToken,
  onMuteChange = () => {},
}: {
  enabled: boolean
  requestVoiceToken: () => Promise<{ url: string; token: string }>
  onMuteChange?: (muted: boolean) => void
}) {
  const voice = useVoice({ enabled, requestVoiceToken, onMuteChange })

  if (!voice.available || !enabled) return null

  return (
    <div>
      {!voice.joined ? (
        <button onClick={voice.join} disabled={voice.joining}>
          {voice.joining ? 'Joining…' : '🎙️ Join voice'}
        </button>
      ) : (
        <>
          <button onClick={voice.toggleMute}>{voice.muted ? '🔇 Unmute' : '🎙️ Mute'}</button>
          <button onClick={voice.leave}>Leave</button>
          {!IS_MOBILE && (
            <label>
              Volume{' '}
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={voice.volume}
                onChange={(e) => voice.setVolume(Number(e.target.value))}
              />
            </label>
          )}
        </>
      )}
      {voice.error && <span role="alert"> {voice.error}</span>}
    </div>
  )
}
