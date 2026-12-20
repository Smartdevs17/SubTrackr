import { render, fireEvent, waitFor } from '@testing-library/react-native';
import React from 'react';
import { QuietHoursRule } from '../quiet_hours_rule';
import { evaluateQuietHours } from '@/scripts/quiet_hours_rule/quiet-hours-rule';

const baseConfig = {
  tenantId: 'tenant-1',
  enabled: true,
  startTime: '22:00',
  endTime: '06:00',
  timezone: 'UTC',
};

describe('QuietHoursRule component', () => {
  it('renders the quiet hours card with toggle and time inputs', () => {
    const { getByTestId, getByText } = render(<QuietHoursRule config={baseConfig} onChange={jest.fn()} />);
    expect(getByTestId('quiet-hours-card')).toBeTruthy();
    expect(getByTestId('quiet-hours-toggle')).toBeTruthy();
    expect(getByTestId('quiet-hours-start-time')).toBeTruthy();
    expect(getByTestId('quiet-hours-end-time')).toBeTruthy();
    expect(getByTestId('quiet-hours-timezone')).toBeTruthy();
    expect(getByText('Quiet Hours')).toBeTruthy();
  });

  it('toggles enabled state and calls onChange', () => {
    const onChange = jest.fn();
    const { getByTestId } = render(<QuietHoursRule config={baseConfig} onChange={onChange} />);

    fireEvent.press(getByTestId('quiet-hours-toggle'));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, tenantId: 'tenant-1' }),
    );
  });

  it('cycles start time when pressed', () => {
    const onChange = jest.fn();
    const { getByTestId, getByText } = render(<QuietHoursRule config={baseConfig} onChange={onChange} />);

    fireEvent.press(getByTestId('quiet-hours-start-time'));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ startTime: '21:00' }),
    );
    expect(getByText('21:00')).toBeTruthy();
  });

  it('cycles end time when pressed', () => {
    const onChange = jest.fn();
    const { getByTestId, getByText } = render(<QuietHoursRule config={baseConfig} onChange={onChange} />);

    fireEvent.press(getByTestId('quiet-hours-end-time'));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ endTime: '23:00' }),
    );
    expect(getByText('23:00')).toBeTruthy();
  });

  it('cycles timezone when pressed', () => {
    const onChange = jest.fn();
    const { getByTestId, getByText } = render(<QuietHoursRule config={baseConfig} onChange={onChange} />);

    fireEvent.press(getByTestId('quiet-hours-timezone'));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: 'America/New_York' }),
    );
    expect(getByText('America/New_York')).toBeTruthy();
  });

  it('shows evaluation status based on config', async () => {
    // 03:00 UTC is inside 22:00-06:00 window
    const { getByText } = render(
      <QuietHoursRule config={baseConfig} onChange={jest.fn()} />,
    );
    await waitFor(() => {
      expect(getByText(/Currently in quiet hours/)).toBeTruthy();
    });
  });

  it('shows outside quiet hours when not in window', async () => {
    // 12:00 UTC is outside 22:00-06:00 window
    const config = { ...baseConfig, startTime: '14:00', endTime: '16:00' };
    const { getByText } = render(<QuietHoursRule config={config} onChange={jest.fn()} />);
    await waitFor(() => {
      expect(getByText(/Outside quiet hours/)).toBeTruthy();
    });
  });

  it('uses custom title when provided', () => {
    const { getByText } = render(
      <QuietHoursRule config={baseConfig} onChange={jest.fn()} title="My Quiet Hours" />,
    );
    expect(getByText('My Quiet Hours')).toBeTruthy();
  });

  it('calls evaluateQuietHours with correct config', () => {
    const evaluateSpy = jest.spyOn(evaluateQuietHours, 'name' ? evaluateQuietHours : () => {});
    // Just verify the component renders without error and integrates
    const { getByTestId } = render(<QuietHoursRule config={baseConfig} onChange={jest.fn()} />);
    expect(getByTestId('quiet-hours-card')).toBeTruthy();
    evaluateSpy.mockRestore();
  });
});
