import { Segmented } from '../insights/Segmented';
import { SettingsSection } from '../ui/SettingsRows';
import { useTheme, type ThemeChoice } from '../theme';

const OPTIONS: readonly { id: ThemeChoice; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];

/** Light, dark, or the OS's choice; remembered on this device (`web/theme.ts`). */
export function AppearanceSection({ id }: { id: string }) {
  const [theme, setTheme] = useTheme();
  return (
    <SettingsSection id={id} title="Appearance" description="Remembered on this device. System follows your device's light or dark setting.">
      <Segmented label="Theme" options={OPTIONS} value={theme} onChange={setTheme} />
    </SettingsSection>
  );
}
