/**
 * Voice assistant (Widgets → Add-ons)
 *
 * GET/PUT /api/voice/settings. The assistant is installed on the mirror over
 * SSH (scripts/install-voice.sh); until then this screen only explains what
 * it is and how to install it. Once installed: on/off, the live status, the
 * wake phrase, presence and spoken-reply options, and the owner's optional
 * Anthropic API key (PUT/DELETE /api/voice/api-key).
 *
 * The API key is write-only: it lives in this screen's state only while the
 * sheet is open, is never stored on the phone or logged, and is cleared as
 * soon as it has been sent.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Haptics from 'expo-haptics';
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
import { PrimaryButton, SecondaryButton, Sheet } from '@/components/calendar/ui';
import {
  AddonLoadError,
  InstallNotice,
  addonStyles as styles,
} from '@/components/addons/AddonStates';
import { useAddonSettings } from '@/components/addons/useAddonSettings';
import { api, type VoiceSettings, type VoiceSettingsResponse } from '@/lib/api';
import {
  WAKE_WORD_MAX,
  addonErrorMessage,
  apiKeyError,
  normalizeWakeWord,
  thingsToTry,
  voiceProblemDetail,
  voiceStatusLine,
  wakeWordError,
} from '@/lib/addons';
import { colors } from '@/lib/theme';

const loadVoice = () => api.getVoiceSettings();
const saveVoice = (changes: Partial<VoiceSettings>) => api.setVoiceSettings(changes);
const pollVoice = (d: VoiceSettingsResponse) => d.status.installed && d.settings.enabled;

export default function VoiceScreen() {
  const {
    data,
    setData,
    loading,
    refreshing,
    loadError,
    saving,
    toast,
    setToast,
    refresh,
    retry,
    update,
  } = useAddonSettings<VoiceSettings, VoiceSettingsResponse>({
    addon: 'voice',
    load: loadVoice,
    save: saveVoice,
    poll: pollVoice,
  });

  // Whether the Spotify speaker is installed and on, for a music example in
  // "Things to try". Unknown (old mirror, offline) leaves it out.
  const [spotifyOn, setSpotifyOn] = useState(false);
  useFocusEffect(
    useCallback(() => {
      api
        .getSpotifySettings()
        .then((r) => setSpotifyOn(r.status.installed && r.settings.enabled))
        .catch(() => setSpotifyOn(false));
    }, [])
  );

  // Wake phrase draft: follows the mirror until the user starts editing.
  const [wakeDraft, setWakeDraft] = useState('');
  const [wakeTouched, setWakeTouched] = useState(false);
  const savedWake = data?.settings.wakeWord ?? '';
  const wakeDirty = useRef(false);
  useEffect(() => {
    if (!wakeDirty.current) setWakeDraft(savedWake);
  }, [savedWake]);

  // API key sheet. The key exists only in this state while the sheet is open.
  const [keySheet, setKeySheet] = useState(false);
  const [keyDraft, setKeyDraft] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [removeSheet, setRemoveSheet] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const closeKeySheet = () => {
    if (keyBusy) return;
    setKeySheet(false);
    setKeyDraft('');
    setKeyError(null);
  };

  const saveKey = async () => {
    if (keyBusy || !data) return;
    const problem = apiKeyError(keyDraft);
    if (problem) {
      setKeyError(problem);
      return;
    }
    setKeyBusy(true);
    try {
      await api.setVoiceApiKey(keyDraft.trim());
      setKeyDraft('');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      const current = data;
      setData({ ...current, settings: { ...current.settings, hasApiKey: true } });
      setKeySheet(false);
      setToast({ message: 'API key saved on the mirror', type: 'success' });
    } catch (e) {
      // Never log here: the request carried the key.
      setKeyError(addonErrorMessage(e, 'voice', 'Couldn’t save the key. Try again.'));
    } finally {
      setKeyBusy(false);
    }
  };

  const removeKey = async () => {
    if (removeBusy || !data) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await api.removeVoiceApiKey();
      setData({ ...data, settings: { ...data.settings, hasApiKey: false } });
      setRemoveSheet(false);
      setToast({ message: 'API key removed from the mirror', type: 'success' });
    } catch (e) {
      setRemoveError(addonErrorMessage(e, 'voice', 'Couldn’t remove the key. Try again.'));
    } finally {
      setRemoveBusy(false);
    }
  };

  const wakeProblem = wakeWordError(wakeDraft);
  const wakeChanged = normalizeWakeWord(wakeDraft) !== normalizeWakeWord(savedWake);

  const saveWake = async () => {
    setWakeTouched(true);
    if (wakeProblem || !wakeChanged || saving) return;
    const ok = await update(
      { wakeWord: normalizeWakeWord(wakeDraft) },
      'Couldn’t change the wake phrase.'
    );
    if (ok) {
      // Show the phrase as the mirror stores it (lower case, single spaces).
      wakeDirty.current = false;
      setWakeTouched(false);
      setWakeDraft(normalizeWakeWord(wakeDraft));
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
    body = <AddonLoadError error={loadError} addon="voice" onRetry={retry} />;
  } else if (!data.status.installed) {
    body = (
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.primary} />
        }
      >
        <Text style={styles.intro}>
          Talk to your mirror. Say “hey mirror” and ask for the weather, the winds aloft or a new
          item on a list, and the answer appears on the glass. Listening happens on the mirror
          itself, and the built-in commands work without the internet.
        </Text>
        <View>
          <SectionLabel>WHAT YOU NEED</SectionLabel>
          <RowGroup>
            <Row
              icon="mic-outline"
              title="A USB microphone"
              caption="Plugged into the mirror’s computer"
            />
            <Row
              icon="volume-high-outline"
              title="A speaker (optional)"
              caption="To hear replies; without one, replies show on the mirror only"
            />
          </RowGroup>
        </View>
        <InstallNotice command="./scripts/install-voice.sh" />
      </ScrollView>
    );
  } else {
    const { status, settings } = data;
    const line = voiceStatusLine({ ...status, enabled: settings.enabled });
    const detail = voiceProblemDetail({ ...status, enabled: settings.enabled });
    const examples = thingsToTry(settings.wakeWord, { spotify: spotifyOn });
    const showWakeError = wakeTouched && wakeChanged ? wakeProblem : null;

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
              icon="mic-outline"
              title="Voice assistant"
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
                        ? 'Couldn’t turn the voice assistant on.'
                        : 'Couldn’t turn the voice assistant off.'
                    )
                  }
                  disabled={saving}
                  accessibilityLabel="Voice assistant"
                  accessibilityHint={`Currently: ${line.text}`}
                />
              }
            />
          </RowGroup>
          {detail ? (
            <Notice
              tone="warning"
              icon="warning-outline"
              message={detail}
              style={styles.fieldGap}
            />
          ) : null}
        </View>

        <View>
          <SectionLabel>WAKE PHRASE</SectionLabel>
          <Field
            value={wakeDraft}
            onChangeText={(t) => {
              wakeDirty.current = true;
              setWakeDraft(t);
            }}
            onBlur={() => setWakeTouched(true)}
            onSubmitEditing={saveWake}
            error={showWakeError}
            help="Two to four words. Common words work best; unusual or made-up words may not be recognised."
            placeholder="hey mirror"
            maxLength={WAKE_WORD_MAX + 10}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            returnKeyType="done"
            accessibilityLabel="Wake phrase"
            accessibilityHint="Two to four words the mirror listens for"
          />
          {wakeChanged ? (
            <View style={styles.saveRow}>
              <Button
                label="Cancel"
                variant="secondary"
                size="small"
                onPress={() => {
                  wakeDirty.current = false;
                  setWakeTouched(false);
                  setWakeDraft(savedWake);
                }}
                disabled={saving}
              />
              <Button
                label="Save"
                size="small"
                onPress={saveWake}
                disabled={!!wakeProblem}
                loading={saving}
                accessibilityLabel="Save wake phrase"
                style={styles.saveButton}
              />
            </View>
          ) : null}
        </View>

        <View>
          <SectionLabel>LISTENING</SectionLabel>
          <RowGroup>
            <Row
              title="Only listen when someone is at the mirror"
              caption={
                settings.requirePresence
                  ? 'The microphone is switched off while the camera sees nobody in front of the mirror.'
                  : 'The microphone is always on, even when the display is dark, so you can talk to the mirror from across the room. Music, the time, the weather and showing a widget work with nobody in view; your calendar, lists, chores, reminders and layouts still need you in front of the mirror.'
              }
              trailing={
                <Switch
                  value={settings.requirePresence}
                  onValueChange={(requirePresence) =>
                    update({ requirePresence }, 'Couldn’t change that setting.')
                  }
                  disabled={saving}
                  accessibilityLabel="Only listen when someone is at the mirror"
                />
              }
            />
            <Row
              title="Speak replies"
              caption="Off shows replies on the mirror only."
              trailing={
                <Switch
                  value={settings.speakReplies}
                  onValueChange={(speakReplies) =>
                    update({ speakReplies }, 'Couldn’t change that setting.')
                  }
                  disabled={saving}
                  accessibilityLabel="Speak replies"
                />
              }
            />
          </RowGroup>
        </View>

        <View>
          <SectionLabel>SMARTER UNDERSTANDING</SectionLabel>
          <Text style={styles.intro}>
            The built-in commands work offline. With your own Anthropic API key, a request the
            mirror doesn’t understand is sent to Anthropic as text, never as a recording of your
            voice, to work out what you meant. Anthropic bills that use to your Anthropic account.
          </Text>
          <RowGroup style={styles.fieldGap}>
            <Row
              icon="key-outline"
              title="Anthropic API key"
              value={settings.hasApiKey ? 'Stored on the mirror' : 'Not added'}
              accessibilityLabel={`Anthropic API key, ${settings.hasApiKey ? 'stored on the mirror' : 'not added'}`}
            />
            <Row
              icon={settings.hasApiKey ? 'swap-horizontal-outline' : 'add-circle-outline'}
              title={settings.hasApiKey ? 'Replace key' : 'Add key'}
              tone="accent"
              onPress={() => {
                setKeyDraft('');
                setKeyError(null);
                setKeySheet(true);
              }}
              accessibilityHint="Opens a field to paste your Anthropic API key"
            />
            {settings.hasApiKey ? (
              <Row
                icon="trash-outline"
                title="Remove key"
                tone="danger"
                onPress={() => {
                  setRemoveError(null);
                  setRemoveSheet(true);
                }}
              />
            ) : null}
          </RowGroup>
          <Text style={styles.sectionNote}>
            The key is kept on the mirror only. This app never shows it again.
          </Text>
        </View>

        <View>
          <SectionLabel>THINGS TO TRY</SectionLabel>
          <RowGroup>
            {examples.map((example) => (
              <Row key={example} icon="chatbubble-outline" title={example} />
            ))}
          </RowGroup>
        </View>
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <ScreenHeader title="Voice assistant" fallbackHref="/widgets" />
      {body}

      <Sheet
        visible={keySheet}
        title={data?.settings.hasApiKey ? 'Replace API key' : 'Add API key'}
        body="Paste a key from your Anthropic Console account. It is sent to the mirror once and never shown again."
        onClose={closeKeySheet}
      >
        <Field
          label="Anthropic API key"
          value={keyDraft}
          onChangeText={(t) => {
            setKeyDraft(t);
            if (keyError) setKeyError(null);
          }}
          onSubmitEditing={saveKey}
          error={keyError}
          placeholder="sk-ant-…"
          secureTextEntry
          mono
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          returnKeyType="done"
        />
        <PrimaryButton
          label="Save key"
          onPress={saveKey}
          loading={keyBusy}
          style={styles.sheetButton}
        />
        <SecondaryButton label="Cancel" onPress={closeKeySheet} disabled={keyBusy} />
      </Sheet>

      <Sheet
        visible={removeSheet}
        title="Remove the API key?"
        body="The mirror deletes the key and goes back to the built-in commands only. Nothing more is sent to Anthropic."
        onClose={() => !removeBusy && setRemoveSheet(false)}
      >
        {removeError ? <Notice tone="error" message={removeError} /> : null}
        <SecondaryButton
          label="Remove"
          tone="danger"
          onPress={removeKey}
          loading={removeBusy}
          accessibilityLabel="Confirm remove API key"
        />
        <SecondaryButton
          label="Keep it"
          onPress={() => setRemoveSheet(false)}
          disabled={removeBusy}
        />
      </Sheet>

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
