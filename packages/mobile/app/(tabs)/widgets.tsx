/**
 * Widgets tab: the content the mirror's widgets show (to-do lists, meal plan,
 * photos...) and the add-ons (Spotify speaker, voice assistant), editable
 * without opening the layout editor. Content rows open app/widget-content/
 * [kind].tsx (calendars keep their own screen); the list is lib/widgetContent.ts.
 *
 * "On layout" marks content the person's layout (their own, else the shared
 * one) has a widget for. It is read again whenever the tab comes into focus,
 * as are the add-on states, which change on their own screens.
 */

import { useCallback, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Row, RowGroup, SectionLabel, Text } from '@/components/ui';
import type { IconName } from '@/components/ui/Button';
import { useUser } from '@/context/UserContext';
import { api } from '@/lib/api';
import { addonRowValue, type AddonRowValue } from '@/lib/addons';
import { CONTENT_ENTRIES, kindsOnLayout, type ContentKind } from '@/lib/widgetContent';
import { colors, fonts, spacing, typography } from '@/lib/theme';

export default function WidgetsScreen() {
  const insets = useSafeAreaInsets();
  const { user, currentMirror } = useUser();
  const [onLayout, setOnLayout] = useState<Set<ContentKind>>(new Set());
  const [voiceValue, setVoiceValue] = useState<AddonRowValue | null>(null);
  const [spotifyValue, setSpotifyValue] = useState<AddonRowValue | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const own = user ? api.getUserLayout(user.id).then((l) => l.modules) : Promise.reject();
    const [modules, voice, spotify] = await Promise.allSettled([
      own.catch(() => api.getLayout().then((l) => l?.modules ?? [])),
      api.getVoiceSettings(),
      api.getSpotifySettings(),
    ]);
    setOnLayout(kindsOnLayout(modules.status === 'fulfilled' ? modules.value : null));
    setVoiceValue(
      voice.status === 'fulfilled'
        ? addonRowValue({ ...voice.value.status, enabled: voice.value.settings.enabled })
        : null
    );
    setSpotifyValue(
      spotify.status === 'fulfilled'
        ? addonRowValue({ ...spotify.value.status, enabled: spotify.value.settings.enabled })
        : null
    );
  }, [user]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const openContent = (kind: ContentKind) => {
    if (kind === 'calendars') router.push('/calendars');
    else router.push({ pathname: '/widget-content/[kind]', params: { kind } });
  };

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingTop: insets.top + spacing.xl }]}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
    >
      {/* Reached from the tab bar, so a large title instead of a nav header. */}
      <View style={styles.titleBlock}>
        {currentMirror ? <Text style={styles.mirrorName}>{currentMirror.mirrorName}</Text> : null}
        <Text style={styles.largeTitle} accessibilityRole="header">
          Widgets
        </Text>
      </View>

      <View>
        <SectionLabel>YOUR CONTENT</SectionLabel>
        <RowGroup>
          {CONTENT_ENTRIES.map((entry) => {
            const shown = onLayout.has(entry.kind);
            return (
              <Row
                key={entry.kind}
                icon={entry.icon as IconName}
                title={entry.title}
                caption={entry.caption}
                value={shown ? 'On layout' : undefined}
                onPress={() => openContent(entry.kind)}
                accessibilityLabel={shown ? `${entry.title}, on your layout` : entry.title}
                accessibilityHint={`Edit ${entry.title.toLowerCase()} on the mirror`}
              />
            );
          })}
        </RowGroup>
        <Text style={styles.sectionNote}>
          Changes show on the mirror right away. To add or move a widget, edit the layout.
        </Text>
      </View>

      {/* Add-ons: installed on the mirror over SSH, set up here */}
      <View>
        <SectionLabel>ADD-ONS</SectionLabel>
        <RowGroup>
          <Row
            icon="mic-outline"
            title="Voice assistant"
            caption="Ask the mirror for the weather, lists and more"
            value={voiceValue ?? undefined}
            onPress={() => router.push('/voice')}
            accessibilityLabel={voiceValue ? `Voice assistant, ${voiceValue}` : 'Voice assistant'}
            accessibilityHint="Turn the voice assistant on or off and change its settings"
          />
          <Row
            icon="musical-notes-outline"
            title="Spotify speaker"
            caption="Play Spotify on the mirror"
            value={spotifyValue ?? undefined}
            onPress={() => router.push('/spotify')}
            accessibilityLabel={
              spotifyValue ? `Spotify speaker, ${spotifyValue}` : 'Spotify speaker'
            }
            accessibilityHint="Turn the Spotify speaker on or off and change its settings"
          />
        </RowGroup>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: 28,
  },
  titleBlock: { gap: spacing.xs },
  mirrorName: { ...typography.label, fontFamily: fonts.mono, color: colors.textMuted },
  largeTitle: { ...typography.h1, color: colors.text },
  sectionNote: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
});
