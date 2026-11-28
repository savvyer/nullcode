/** Side-effect module: installs the mock bridge before the app module evaluates. */
import { installMockBridge } from './bridge.ts';

installMockBridge();
