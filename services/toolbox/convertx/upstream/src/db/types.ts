export class Filename {
  id!: number;
  job_id!: number;
  file_name!: string;
  input_file_name!: string;
  output_file_name!: string;
  status!: string;
  error!: string;
}

export class Jobs {
  finished_files!: number;
  id!: number;
  user_id!: number;
  storage_dir!: string;
  date_created!: string;
  status!: string;
  num_files!: number;
  files_detailed!: Filename[];
}

export class User {
  id!: number;
  email!: string;
  password!: string;
}
