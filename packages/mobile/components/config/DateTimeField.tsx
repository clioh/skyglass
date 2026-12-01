/**
 * Date and time fields backed by the platform's native picker
 * (@react-native-community/datetimepicker).
 *
 * The field is a row showing the current value. On iOS tapping it unfolds the
 * picker underneath, inside the sheet; on Android it opens the system dialog.
 * Values are plain local `Date`s: callers turn them into whatever they store
 * (an ISO date, 'HH:MM', month and day).
 */

import { useState } from 'react';
import { Platform, StyleSheet, TouchableOpacity, View } from 'react-native';
import DateTimePicker, { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/ui/Text';
import { colors } from '@/lib/theme';
import { fieldStyles } from './fieldStyles';

interface DateTimeFieldProps {
  mode: 'date' | 'time';
  /** Accessibility label for the row. */
  label: string;
  /** What the picker opens on. */
  value: Date;
  /** Text for the row; null shows `placeholder` (nothing chosen yet). */
  valueText: string | null;
  placeholder?: string;
  onChange: (value: Date) => void;
  /** Shows a clear button while there is a value. */
  onClear?: () => void;
  minimumDate?: Date;
  maximumDate?: Date;
  /** Date style: a month grid, or wheels (quicker for far-off years). */
  iosDisplay?: 'inline' | 'spinner';
  /** Red outline, e.g. the chosen date is not allowed. */
  invalid?: boolean;
}

export function DateTimeField({
  mode,
  label,
  value,
  valueText,
  placeholder = 'Not set',
  onChange,
  onClear,
  minimumDate,
  maximumDate,
  iosDisplay = 'spinner',
  invalid,
}: DateTimeFieldProps) {
  const [open, setOpen] = useState(false);

  const press = () => {
    Haptics.selectionAsync();
    if (Platform.OS === 'android') {
      DateTimePickerAndroid.open({
        mode,
        value,
        minimumDate,
        maximumDate,
        // Wheels reach a far-off year faster than paging a calendar by month.
        display: mode === 'date' && iosDisplay === 'spinner' ? 'spinner' : 'default',
        onValueChange: (_event, date) => onChange(date),
      });
    } else {
      setOpen((o) => !o);
    }
  };

  return (
    <View>
      <View style={[fieldStyles.pickerRow, invalid && fieldStyles.inputError]}>
        <TouchableOpacity
          style={fieldStyles.pickerRowMain}
          onPress={press}
          accessibilityRole="button"
          accessibilityLabel={`${label}, ${valueText ?? placeholder}`}
          accessibilityHint={mode === 'date' ? 'Opens the date picker' : 'Opens the time picker'}
          accessibilityState={Platform.OS === 'ios' ? { expanded: open } : undefined}
        >
          <Ionicons
            name={mode === 'date' ? 'calendar-outline' : 'time-outline'}
            size={18}
            color={colors.textSecondary}
          />
          <Text
            style={valueText ? fieldStyles.pickerValue : fieldStyles.pickerPlaceholder}
            numberOfLines={1}
          >
            {valueText ?? placeholder}
          </Text>
        </TouchableOpacity>
        {onClear && valueText ? (
          <TouchableOpacity
            style={fieldStyles.iconButton}
            onPress={() => {
              Haptics.selectionAsync();
              setOpen(false);
              onClear();
            }}
            accessibilityRole="button"
            accessibilityLabel={`Clear ${label}`}
          >
            <Ionicons name="close-circle" size={18} color={colors.textMuted} />
          </TouchableOpacity>
        ) : (
          <View style={fieldStyles.iconButton}>
            <Ionicons
              name={open ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={colors.textMuted}
            />
          </View>
        )}
      </View>

      {open && Platform.OS === 'ios' ? (
        <DateTimePicker
          mode={mode}
          value={value}
          display={mode === 'date' ? iosDisplay : 'spinner'}
          minimumDate={minimumDate}
          maximumDate={maximumDate}
          themeVariant="dark"
          textColor={colors.text}
          accentColor={colors.text}
          onValueChange={(_event, date) => onChange(date)}
          style={styles.picker}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  picker: { alignSelf: 'stretch' },
});
