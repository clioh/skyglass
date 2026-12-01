/**
 * One kind of widget content (to-do lists, meal plan, photos...), opened from
 * the Widgets tab. The same managers as the layout editor's settings sheet
 * (components/config/*Manager.tsx), full screen, so content can be edited
 * without opening the editor. Everything here lives on the mirror; nothing
 * changes the layout.
 *
 * The to-do and meal plan managers read the layout's widget for its settings
 * (the list it shows; dinner only or all meals). Without such a widget the
 * to-do manager starts on the first list and the meal plan shows all meals.
 * Which list a to-do widget shows is still chosen in the editor.
 */

import { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Redirect, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { ScreenHeader } from '@/components/ScreenHeader';
import { KeyboardAvoidingScreen } from '@/components/KeyboardAvoidingScreen';
import { Text } from '@/components/ui';
import { TodoManager } from '@/components/config/TodoManager';
import { ReminderManager } from '@/components/config/ReminderManager';
import { ChoreManager } from '@/components/config/ChoreManager';
import { PhotoManager } from '@/components/config/PhotoManager';
import { BirthdayManager } from '@/components/config/BirthdayManager';
import { MealPlanManager } from '@/components/config/MealPlanManager';
import { useUser } from '@/context/UserContext';
import { api } from '@/lib/api';
import type { ModuleInstance } from '@/lib/modules';
import { contentEntry, isContentKind, widgetFor, type ContentKind } from '@/lib/widgetContent';
import { colors, spacing, typography } from '@/lib/theme';

function Manager({ kind, modules }: { kind: ContentKind; modules: ModuleInstance[] | null }) {
  const config = widgetFor(kind, modules)?.config ?? {};
  switch (kind) {
    case 'todos':
      return <TodoManager config={config} />;
    case 'reminders':
      return <ReminderManager />;
    case 'chores':
      return <ChoreManager />;
    case 'photos':
      return <PhotoManager />;
    case 'birthdays':
      return <BirthdayManager />;
    case 'meals':
      return <MealPlanManager config={widgetFor(kind, modules) ? config : { meals: 'all' }} />;
    case 'calendars':
      return <Redirect href="/calendars" />;
  }
}

export default function WidgetContentScreen() {
  const { kind } = useLocalSearchParams<{ kind: string }>();
  const { user } = useUser();
  const [modules, setModules] = useState<ModuleInstance[] | null>(null);
  const [layoutLoaded, setLayoutLoaded] = useState(false);

  // The layout the person sees on the mirror: their own, else the shared one.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      const own = user ? api.getUserLayout(user.id).then((l) => l.modules) : Promise.reject();
      own
        .catch(() => api.getLayout().then((l) => l?.modules ?? []))
        .then((m) => !cancelled && setModules(m))
        .catch(() => !cancelled && setModules(null))
        .finally(() => !cancelled && setLayoutLoaded(true));
      return () => {
        cancelled = true;
      };
    }, [user])
  );

  if (!isContentKind(kind)) {
    return (
      <View style={styles.container}>
        <ScreenHeader title="Widgets" fallbackHref="/widgets" />
        <Text style={styles.missing}>This page doesn’t exist.</Text>
      </View>
    );
  }

  const entry = contentEntry(kind);
  return (
    <View style={styles.container}>
      <ScreenHeader title={entry.title} fallbackHref="/widgets" />
      {/* iOS: the ScrollView insets itself for the keyboard; Android: padding. */}
      <KeyboardAvoidingScreen avoidOnIOS={false}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          {/* Wait for the layout so the managers start from the widget's settings. */}
          {layoutLoaded ? <Manager kind={kind} modules={modules} /> : null}
        </ScrollView>
      </KeyboardAvoidingScreen>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: {
    paddingHorizontal: spacing.lg,
    paddingTop: 12,
    paddingBottom: spacing.xl,
    gap: spacing.lg,
  },
  missing: {
    ...typography.body,
    color: colors.textMuted,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
  },
});
