import { SignInForm } from './sign-in-form';

// The app's own address, top page (F96): direct sign-in by email and one-time
// code. An owner whose email is on file gets a code; nothing here needs
// Command Center.
export default function SignInPage() {
  return <SignInForm />;
}
