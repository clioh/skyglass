/**
 * Spotify speaker (Widgets → Add-ons). See docs/SPOTIFY.md.
 *
 * GET/PUT /api/spotify/settings. The speaker (Spotify Soloist) is installed
 * on the mirror over SSH (scripts/install-spotify.sh); until then this screen
 * only explains what it needs. Once installed: on/off, the live status and
 * what is playing, the name in Spotify's device list, the starting volume, the
 * default playlist (what "play" starts by voice when there is nothing to
 * resume) and the full-screen idle screen. Playback is controlled from the
 * Spotify app or by voice (app/voice.tsx), never from here. A new name or
 * starting volume restarts the speaker on the mirror.
 */

import { useEffect, useRef, useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { router } from 'expo-router';
import {
  Button,
  Field,
  Notice,
  Row,
  RowGroup,
  SectionLabel,
  Spinner,
  Switch,
  Text,
} from '@/components/ui';
import { ErrorToast, ScreenHeader } from '@/components';
import { NumberStepper } from '@/components/config/controls';
import {
  AddonLoadError,
  InstallNotice,
  addonStyles as styles,
} from '@/components/addons/AddonStates';
import { useAddonSettings } from '@/components/addons/useAddonSettings';
import { api, type SpotifySettings, type SpotifySettingsResponse } from '@/lib/api';
import {
  SPOTIFY_NAME_MAX,
  normalizeSpotifyUri,
  spotifyLinkError,
  spotifyNameError,
  spotifyUriKind,
  spotifyProblemDetail,
  spotifyStatusLine,
  trackCaption,
} from '@/lib/addons';
import { colors } from '@/lib/theme';

const loadSpotify = () => api.getSpotifySettings();
const saveSpotify = (changes: Partial<SpotifySettings>) => api.setSpotifySettings(changes);
const pollSpotify = (d: SpotifySettingsResponse) => d.status.installed && d.settings.enabled;

/** Wait this long after the last stepper change before saving the volume. */
const VOLUME_SAVE_DELAY_MS = 700;

export default function SpotifyScreen() {
  const {
    data,
    isBusy,
    loading,
    refreshing,
    loadError,
    saving,
    toast,
    setToast,
    refresh,
    retry,
    update,
  } = useAddonSettings<SpotifySettings, SpotifySettingsResponse>({
    addon: 'spotify',
    load: loadSpotify,
    save: saveSpotify,
    poll: pollSpotify,
  });

  // Speaker name draft: follows the mirror until the user starts editing.
  const savedName = data?.settings.deviceName ?? '';
  const [nameDraft, setNameDraft] = useState('');
  const nameDirty = useRef(false);
  useEffect(() => {
    if (!nameDirty.current) setNameDraft(savedName);
  }, [savedName]);

  // Starting volume: the stepper changes a local value; it is saved once the
  // taps stop. A failed save puts the mirror's value back.
  const savedVolume = data?.settings.initialVolume ?? 50;
  const [volume, setVolume] = useState(savedVolume);
  const savedVolumeRef = useRef(savedVolume);
  savedVolumeRef.current = savedVolume;
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const volumePending = useRef(false);
  useEffect(() => {
    if (!volumePending.current) setVolume(savedVolume);
  }, [savedVolume]);
  useEffect(
    () => () => {
      if (volumeTimer.current) clearTimeout(volumeTimer.current);
    },
    []
  );

  const scheduleVolumeSave = (next: number) => {
    setVolume(next);
    volumePending.current = true;
    if (volumeTimer.current) clearTimeout(volumeTimer.current);
    const run = async () => {
      if (isBusy()) {
        volumeTimer.current = setTimeout(run, 300);
        return;
      }
      volumeTimer.current = null;
      const ok = await update({ initialVolume: next }, 'Couldn’t change the starting volume.');
      volumePending.current = false;
      if (!ok) setVolume(savedVolumeRef.current);
    };
    volumeTimer.current = setTimeout(run, VOLUME_SAVE_DELAY_MS);
  };
  const nameProblem = spotifyNameError(nameDraft);
  const nameChanged = nameDraft.trim() !== savedName;

  const saveName = async () => {
    if (nameProblem || !nameChanged || saving) return;
    const ok = await update({ deviceName: nameDraft.trim() }, 'Couldn’t rename the speaker.');
    if (ok) nameDirty.current = false;
  };

  // Default playlist: a pasted link, saved as a URI. Empty draft = nothing to save.
  const [linkDraft, setLinkDraft] = useState('');
  const linkProblem = spotifyLinkError(linkDraft);
  const linkChanged = linkDraft.trim() !== '';

  const saveLink = async () => {
    if (!linkChanged || linkProblem || saving) return;
    const ok = await update(
      { defaultUri: normalizeSpotifyUri(linkDraft) },
      'Couldn’t save the default playlist.'
    );
    if (ok) {
      setLinkDraft('');
    }
  };

  let body;
  if (loading) {
    body = (
      <View style={styles.centeredLoading}>
        <Spinner size="large" />
      </View>
    );
  } else if (loadError || !data) {
    body = <AddonLoadError error={loadError} addon="spotify" onRetry={retry} />;
  } else if (!data.status.installed) {
    body = (
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.primary} />
        }
      >
        <Text style={styles.intro}>
          Turn the mirror into a Spotify Connect speaker. Pick it in the Spotify app’s device list
          and the mirror plays the music and shows what’s on.
        </Text>
        <View>
          <SectionLabel>WHAT YOU NEED</SectionLabel>
          <RowGroup>
            <Row
              icon="musical-notes-outline"
              title="Spotify Premium"
              caption="Free accounts can’t play on Connect speakers"
            />
            <Row
              icon="key-outline"
              title="A Soloist API key"
              caption="Your own, from Spotify for Developers; the installer asks for it"
            />
            <Row
              icon="volume-high-outline"
              title="A speaker"
              caption="A USB speaker, or the screen’s own speakers over HDMI"
            />
          </RowGroup>
        </View>
        <InstallNotice command="./scripts/install-spotify.sh" />
      </ScrollView>
    );
  } else {
    const { status, settings } = data;
    const live = { ...status, enabled: settings.enabled };
    const line = spotifyStatusLine(live);
    const detail = spotifyProblemDetail(live);
    const track = settings.enabled ? status.track : null;
    const showNameError = nameChanged ? nameProblem : null;

    body = (
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.primary} />
        }
      >
        <View>
          <RowGroup>
            <Row
              icon="musical-notes-outline"
              title="Spotify speaker"
              caption={
                <Text style={line.tone === 'warning' ? styles.warningText : undefined}>
                  {line.text}
                </Text>
              }
              trailing={
                <Switch
                  value={settings.enabled}
                  onValueChange={(enabled) =>
                    update(
                      { enabled },
                      enabled
                        ? 'Couldn’t turn the Spotify speaker on.'
                        : 'Couldn’t turn the Spotify speaker off.'
                    )
                  }
                  disabled={saving}
                  accessibilityLabel="Spotify speaker"
                  accessibilityHint={`Currently: ${line.text}`}
                />
              }
            />
            {track ? (
              <Row
                icon={status.state === 'playing' ? 'play-outline' : 'pause-outline'}
                title={track.title}
                caption={trackCaption(track)}
                accessibilityLabel={`${status.state === 'playing' ? 'Playing' : 'Paused'}: ${track.title}, ${trackCaption(track)}`}
              />
            ) : null}
          </RowGroup>
          {detail ? (
            <Notice
              tone="warning"
              icon="warning-outline"
              message={detail}
              style={styles.fieldGap}
            />
          ) : null}
          <Text style={styles.sectionNote}>
            Pick music, play, pause and change the volume from the Spotify app. Spotify Premium is
            needed, and anyone on your WiFi with Spotify can pick the mirror.
          </Text>
        </View>

        <View>
          <SectionLabel>VOICE CONTROL</SectionLabel>
          <RowGroup>
            <Row
              icon="mic-outline"
              title="Control it by voice"
              caption="With the voice assistant on: “Hey mirror, play Spotify”, “…pause”, “…next song”, “…turn it down”. Voice can’t search for music."
              onPress={() => router.push('/voice')}
              accessibilityHint="Opens the voice assistant settings"
            />
          </RowGroup>
        </View>

        <View>
          <SectionLabel>SPEAKER NAME</SectionLabel>
          <Field
            value={nameDraft}
            onChangeText={(t) => {
              nameDirty.current = true;
              setNameDraft(t);
            }}
            onSubmitEditing={saveName}
            error={showNameError}
            help="The name in the Spotify app’s device list. Saving a new name restarts the speaker, which interrupts a playing track."
            placeholder="SkyGlass"
            maxLength={SPOTIFY_NAME_MAX}
            autoCorrect={false}
            returnKeyType="done"
            accessibilityLabel="Speaker name"
          />
          {nameChanged ? (
            <View style={styles.saveRow}>
              <Button
                label="Cancel"
                variant="secondary"
                size="small"
                onPress={() => {
                  nameDirty.current = false;
                  setNameDraft(savedName);
                }}
                disabled={saving}
              />
              <Button
                label="Save"
                size="small"
                onPress={saveName}
                disabled={!!nameProblem}
                loading={saving}
                accessibilityLabel="Save speaker name"
                style={styles.saveButton}
              />
            </View>
          ) : null}
        </View>

        <View>
          <SectionLabel>STARTING VOLUME</SectionLabel>
          <NumberStepper
            label="Starting volume"
            value={volume}
            min={0}
            max={100}
            step={5}
            unit="%"
            onChange={scheduleVolumeSave}
          />
          <Text style={styles.sectionNote}>
            The volume the speaker starts at. Changing it restarts the speaker, which interrupts a
            playing track. To change the volume while music plays, use the Spotify app or your
            voice.
          </Text>
        </View>

        <View>
          <SectionLabel>DEFAULT PLAYLIST</SectionLabel>
          {settings.defaultUri ? (
            <RowGroup style={styles.fieldGapBottom}>
              <Row
                icon="list-outline"
                title={spotifyUriKind(settings.defaultUri) ?? 'Spotify link'}
                caption={settings.defaultUri}
                captionMono
                accessibilityLabel={`Default ${(spotifyUriKind(settings.defaultUri) ?? 'Spotify link').toLowerCase()} set`}
              />
              <Row
                icon="trash-outline"
                title="Remove default playlist"
                tone="danger"
                disabled={saving}
                onPress={() => update({ defaultUri: '' }, 'Couldn’t remove the default playlist.')}
              />
            </RowGroup>
          ) : null}
          <Field
            value={linkDraft}
            onChangeText={setLinkDraft}
            onSubmitEditing={saveLink}
            error={linkChanged ? linkProblem : null}
            help="Used when you say “play” and there is nothing to resume. In Spotify, tap Share → Copy link on a playlist, album, song or episode and paste it here."
            placeholder={
              settings.defaultUri
                ? 'Paste a link to replace it'
                : 'https://open.spotify.com/playlist/…'
            }
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            keyboardType="url"
            returnKeyType="done"
            accessibilityLabel={
              settings.defaultUri ? 'Replace default playlist link' : 'Default playlist link'
            }
          />
          {linkChanged ? (
            <View style={styles.saveRow}>
              <Button
                label="Cancel"
                variant="secondary"
                size="small"
                onPress={() => setLinkDraft('')}
                disabled={saving}
              />
              <Button
                label="Save"
                size="small"
                onPress={saveLink}
                disabled={!!linkProblem}
                loading={saving}
                accessibilityLabel="Save default playlist"
                style={styles.saveButton}
              />
            </View>
          ) : null}
        </View>

        <View>
          <SectionLabel>IDLE SCREEN</SectionLabel>
          <RowGroup>
            <Row
              title="Show what’s playing when nobody is at the mirror"
              caption="Keeps the display on while a track plays and shows it full screen."
              trailing={
                <Switch
                  value={settings.idleScreen}
                  onValueChange={(idleScreen) =>
                    update({ idleScreen }, 'Couldn’t change that setting.')
                  }
                  disabled={saving}
                  accessibilityLabel="Show what’s playing when nobody is at the mirror"
                />
              }
            />
          </RowGroup>
        </View>
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <ScreenHeader title="Spotify speaker" fallbackHref="/widgets" />
      {body}
      <ErrorToast
        visible={toast !== null}
        message={toast?.message ?? ''}
        type={toast?.type ?? 'info'}
        onDismiss={() => setToast(null)}
        dismissAfter={3000}
      />
    </View>
  );
}
